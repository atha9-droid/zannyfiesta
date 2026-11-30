import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import {
  createAdminProduct,
  deleteAdminProduct,
  deleteUserPcBuild,
  getAdminDashboardSummary,
  getAllEnrichedProducts,
  getArticles,
  getCategories,
  getCompatibilityRulesList,
  getEnrichedProductById,
  getRetailers,
  getUserDashboardData,
  getUserPublicProfile,
  recordAffiliateClick,
  saveComparisonRecord,
  saveUserPcBuild,
  subscribeNewsletter,
  toggleUserFavourite,
  updateAdminProductPrice,
  updateUserProfileAndPrefs,
} from './src/db/repository.ts';
import { optionalAuth, requireAdmin, requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { createRateLimiter } from './src/server/rateLimit.ts';
import { runHybridRecommendation } from './src/server/services/recommendationEngine.ts';
import { generatePcBuild, validatePcBuild } from './src/server/services/pcBuilderEngine.ts';
import {
  calculateMonitorPpi,
  calculatePsu,
  calculateRamRecommendation,
  calculateSetupBudgetPlan,
  calculateStorageRecommendation,
  compareProducts,
  estimateBottleneck,
  estimateFps,
  runPcUpgradeAdvisor,
} from './src/server/services/toolsEngine.ts';
import {
  AdminProductCreateSchema,
  CompareRequestSchema,
  PcBuildGenerateSchema,
  PcBuildValidateSchema,
  RecommendationRequestSchema,
  type EnrichedProduct,
  type PcSlotKey,
} from './src/shared/types.ts';

const PORT = Number(process.env.PORT) || 3000;
const app = express();

// CORS for the separately hosted Netlify frontend. Set CORS_ORIGIN to a
// comma-separated list of trusted origins (for example, https://example.netlify.app).
const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173,http://localhost:3000')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// Security headers (iframe-compatible)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const apiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 120, keyPrefix: 'api' });
const aiLimiter = createRateLimiter({ windowMs: 60_000, maxRequests: 25, keyPrefix: 'ai' });

app.use('/api', apiLimiter);

// --- Health & SEO ---
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', brand: process.env.BRAND_NAME || 'TECHVERSE' });
});

app.get('/robots.txt', (_req, res) => {
  const baseUrl = process.env.APP_URL || 'http://localhost:3000';
  res.type('text/plain').send(`User-agent: *\nAllow: /\nSitemap: ${baseUrl}/sitemap.xml\n`);
});

app.get('/sitemap.xml', async (_req, res) => {
  try {
    const baseUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
    const [categories, products] = await Promise.all([getCategories(), getAllEnrichedProducts()]);
    const urls = [
      '/',
      '/advisor',
      '/pc-builder',
      '/explore',
      '/compare',
      '/tools',
      '/insights',
      ...categories.map((c) => `/explore?category=${encodeURIComponent(c.slug)}`),
      ...products.map((p) => `/product/${encodeURIComponent(p.slug)}`),
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
      .map((u) => `  <url><loc>${baseUrl}${u}</loc></url>`)
      .join('\n')}\n</urlset>`;
    res.type('application/xml').send(xml);
  } catch (error) {
    console.error('Sitemap error:', error);
    res.status(500).send('Unable to generate sitemap');
  }
});

// --- Auth & User Profile (Firebase Auth synced with Cloud SQL) ---
app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const profile = await getUserPublicProfile(req.user!.uid);
    if (!profile) return res.status(404).json({ error: 'User profile not found.' });
    res.json({ user: profile });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load profile.' });
  }
});

app.put('/api/user/preferences', requireAuth, async (req: AuthRequest, res) => {
  const schema = z.object({
    name: z.string().trim().min(2).max(80).optional(),
    defaultBudgetInr: z.number().min(10000).max(1000000).optional(),
    preferredBrands: z.array(z.string().max(40)).max(12).optional(),
    primaryUsage: z.string().max(40).optional(),
    theme: z.enum(['dark', 'light']).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid preferences payload.', details: parsed.error.flatten() });
  }
  try {
    const user = await updateUserProfileAndPrefs(req.user!.uid, parsed.data);
    res.json({ user });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to update preferences.' });
  }
});

// --- Catalog, Search & Articles ---
app.get('/api/categories', async (_req, res) => {
  try {
    const cats = await getCategories();
    res.json({ categories: cats });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load categories.' });
  }
});

app.get('/api/retailers', async (_req, res) => {
  try {
    const list = await getRetailers();
    res.json({ retailers: list });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load retailers.' });
  }
});

app.get('/api/articles', async (_req, res) => {
  try {
    const list = await getArticles();
    res.json({ articles: list });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load articles.' });
  }
});

app.get('/api/products/search', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const limit = Math.min(20, Math.max(1, parseInt(String(req.query.limit ?? '8'), 10) || 8));
    if (!q) return res.json({ products: [], categories: [] });

    const [allProducts, allCategories] = await Promise.all([getAllEnrichedProducts(), getCategories()]);
    const matchedProducts = allProducts
      .filter((p) => {
        const hay = `${p.name} ${p.brand} ${p.categorySlug} ${p.shortSummary} ${p.usageTags.join(' ')} ${JSON.stringify(p.specs)}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, limit);

    const matchedCategories = allCategories.filter(
      (c) => c.name.toLowerCase().includes(q) || c.slug.toLowerCase().includes(q)
    );

    res.json({ products: matchedProducts, categories: matchedCategories });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Search failed.' });
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const category = req.query.category ? String(req.query.category).toLowerCase() : null;
    const brand = req.query.brand ? String(req.query.brand).toLowerCase() : null;
    const q = req.query.q ? String(req.query.q).trim().toLowerCase() : null;
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : null;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : null;
    const minRam = req.query.minRam ? Number(req.query.minRam) : null;
    const sort = String(req.query.sort ?? 'recommended');
    const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(String(req.query.pageSize ?? '50'), 10) || 50));

    let list = await getAllEnrichedProducts();

    if (category && category !== 'all') {
      if (category === 'devices') {
        list = list.filter((p) => ['laptops', 'desktops', 'smartphones', 'tablets'].includes(p.categorySlug));
      } else if (category === 'components') {
        list = list.filter((p) =>
          ['cpus', 'gpus', 'motherboards', 'ram', 'ssds', 'hdds', 'psus', 'cabinets', 'coolers'].includes(p.categorySlug)
        );
      } else {
        list = list.filter((p) => p.categorySlug === category);
      }
    }
    if (brand && brand !== 'all') {
      list = list.filter((p) => p.brand.toLowerCase() === brand);
    }
    if (q) {
      list = list.filter((p) =>
        `${p.name} ${p.brand} ${p.categorySlug} ${p.shortSummary} ${JSON.stringify(p.specs)}`.toLowerCase().includes(q)
      );
    }
    if (minPrice != null && !Number.isNaN(minPrice)) {
      list = list.filter((p) => (p.bestPrice?.priceInr ?? 0) >= minPrice);
    }
    if (maxPrice != null && !Number.isNaN(maxPrice)) {
      list = list.filter((p) => (p.bestPrice?.priceInr ?? Infinity) <= maxPrice);
    }
    if (minRam != null && !Number.isNaN(minRam)) {
      list = list.filter((p) => (p.specs.ramGb ?? 0) >= minRam);
    }

    if (sort === 'price_asc') {
      list.sort((a, b) => (a.bestPrice?.priceInr ?? Infinity) - (b.bestPrice?.priceInr ?? Infinity));
    } else if (sort === 'price_desc') {
      list.sort((a, b) => (b.bestPrice?.priceInr ?? 0) - (a.bestPrice?.priceInr ?? 0));
    } else if (sort === 'performance') {
      list.sort((a, b) => (b.benchmark?.gamingIndex ?? 0) - (a.benchmark?.gamingIndex ?? 0));
    } else if (sort === 'rating') {
      list.sort((a, b) => (b.verifiedRating ?? 0) - (a.verifiedRating ?? 0));
    }

    const total = list.length;
    const start = (page - 1) * pageSize;
    const paginated = list.slice(start, start + pageSize);

    res.json({
      products: paginated,
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load products.' });
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    const product = await getEnrichedProductById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found.' });
    res.json({ product });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to fetch product.' });
  }
});

// --- Hybrid AI Tech Advisor ---
app.post('/api/recommendations', aiLimiter, optionalAuth, async (req: AuthRequest, res) => {
  const parsed = RecommendationRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid recommendation query.', details: parsed.error.flatten() });
  }
  if (!parsed.data.query?.trim() && !parsed.data.guided) {
    return res.status(400).json({ error: 'Enter a natural-language query or fill out the guided advisor form.' });
  }
  try {
    const result = await runHybridRecommendation({
      query: parsed.data.query,
      guided: parsed.data.guided,
      userId: req.user?.uid ?? null,
    });
    res.json(result);
  } catch (error: any) {
    console.error('Recommendation error:', error);
    res.status(500).json({ error: error.message || 'Unable to generate recommendations right now.' });
  }
});

// --- Product Comparison ---
app.post('/api/compare', optionalAuth, async (req: AuthRequest, res) => {
  const parsed = CompareRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Select between 2 and 4 valid products to compare.' });
  }
  try {
    const all = await getAllEnrichedProducts();
    const selected = parsed.data.productIds
      .map((id) => all.find((p) => p.id === id))
      .filter((p): p is EnrichedProduct => Boolean(p));

    if (selected.length < 2) {
      return res.status(404).json({ error: 'Could not find at least 2 valid products for comparison.' });
    }
    const comparison = compareProducts(selected, parsed.data.usageFocus);
    await saveComparisonRecord(req.user?.uid ?? null, selected.map((s) => s.id), parsed.data.usageFocus);
    res.json(comparison);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Comparison failed.' });
  }
});

// --- PC Builder & Compatibility Engine ---
app.post('/api/pc-builder/generate', async (req, res) => {
  const parsed = PcBuildGenerateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid PC build parameters.', details: parsed.error.flatten() });
  }
  try {
    const build = await generatePcBuild(parsed.data);
    res.json(build);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to generate PC build.' });
  }
});

app.post('/api/pc-builder/validate', async (req, res) => {
  const parsed = PcBuildValidateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid component slots payload.' });
  }
  try {
    const all = await getAllEnrichedProducts();
    const map = new Map(all.map((p) => [p.id, p]));
    const resolvedSlots: Partial<Record<PcSlotKey, EnrichedProduct | null>> = {};
    for (const [slot, prodId] of Object.entries(parsed.data.slots)) {
      resolvedSlots[slot as PcSlotKey] = prodId ? map.get(prodId) ?? null : null;
    }
    const validation = validatePcBuild(resolvedSlots, parsed.data.budgetInr);
    res.json({ slots: resolvedSlots, validation });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Validation failed.' });
  }
});

// --- Gaming & Hardware Tools (10 utilities) ---
app.post('/api/tools/psu-calculator', async (req, res) => {
  const schema = z.object({
    cpuId: z.string().optional(),
    gpuId: z.string().optional(),
    customCpuTdp: z.number().min(15).max(400).optional(),
    customGpuTdp: z.number().min(0).max(650).optional(),
    ramSticks: z.number().int().min(1).max(8).default(2),
    nvmeDrives: z.number().int().min(0).max(6).default(1),
    sataDrives: z.number().int().min(0).max(8).default(0),
    fansCount: z.number().int().min(1).max(12).default(4),
    overclocking: z.boolean().default(false),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid PSU calculator inputs.' });
  try {
    res.json(await calculatePsu(parsed.data));
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Calculation failed.' });
  }
});

app.post('/api/tools/bottleneck', async (req, res) => {
  const schema = z.object({
    cpuId: z.string().min(1),
    gpuId: z.string().min(1),
    resolution: z.enum(['1080p', '1440p', '4k']).default('1080p'),
    workload: z.enum(['gaming', 'esports', 'rendering']).default('gaming'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Select both a CPU and GPU.' });
  try {
    res.json(await estimateBottleneck(parsed.data));
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Bottleneck estimation failed.' });
  }
});

app.post('/api/tools/fps-estimator', async (req, res) => {
  const schema = z.object({
    cpuId: z.string().min(1),
    gpuId: z.string().min(1),
    resolution: z.enum(['1080p', '1440p', '4k']).default('1080p'),
    quality: z.enum(['medium', 'high', 'ultra']).default('high'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Select a valid CPU, GPU, and resolution.' });
  try {
    res.json(await estimateFps(parsed.data));
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'FPS estimation failed.' });
  }
});

app.post('/api/tools/ram-calculator', (req, res) => {
  const schema = z.object({
    usage: z.enum(['everyday', 'gaming', 'coding', 'video-editing', '3d-ai']),
    multitasking: z.enum(['light', 'moderate', 'heavy']),
    futureProofYears: z.number().int().min(1).max(7).default(3),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid RAM calculator inputs.' });
  res.json(calculateRamRecommendation(parsed.data));
});

app.post('/api/tools/storage-calculator', (req, res) => {
  const schema = z.object({
    aaaGamesCount: z.number().int().min(0).max(50).default(4),
    esportsGamesCount: z.number().int().min(0).max(30).default(3),
    video4kHours: z.number().min(0).max(200).default(2),
    photosRawGb: z.number().min(0).max(5000).default(50),
    osAndAppsGb: z.number().min(50).max(1000).default(150),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid storage inputs.' });
  res.json(calculateStorageRecommendation(parsed.data));
});

app.post('/api/tools/ppi-calculator', (req, res) => {
  const schema = z.object({
    widthPx: z.number().int().min(640).max(7680),
    heightPx: z.number().int().min(480).max(4320),
    diagonalInches: z.number().min(10).max(65),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid display dimensions.' });
  res.json(calculateMonitorPpi(parsed.data));
});

app.post('/api/tools/budget-planner', (req, res) => {
  const schema = z.object({
    totalBudgetInr: z.number().min(35000).max(1500000),
    includeMonitor: z.boolean().default(true),
    includePeripherals: z.boolean().default(true),
    includeDeskChair: z.boolean().default(false),
    focus: z.enum(['gaming', 'creator', 'competitive']).default('gaming'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid setup budget parameters.' });
  res.json(calculateSetupBudgetPlan(parsed.data));
});

app.post('/api/tools/upgrade-advisor', async (req, res) => {
  const schema = z.object({
    currentCpuTier: z.enum(['entry', 'mid', 'high']),
    currentGpuTier: z.enum(['integrated', 'entry', 'mid', 'high']),
    currentRamGb: z.number().int().min(4).max(128),
    hasNvmeSsd: z.boolean(),
    psuWatts: z.number().int().min(300).max(1600),
    upgradeBudgetInr: z.number().min(3000).max(300000),
    goal: z.enum(['gaming-1080p', 'gaming-1440p', 'video-editing', 'general-speed']),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid upgrade advisor inputs.' });
  try {
    res.json(await runPcUpgradeAdvisor(parsed.data));
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Upgrade advisor failed.' });
  }
});

// --- User Dashboard, Saved Builds & Favourites (Auth Required) ---
app.get('/api/user/dashboard', requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = await getUserDashboardData(req.user!.uid);
    res.json(data);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load dashboard.' });
  }
});

app.get('/api/user/favourites', requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = await getUserDashboardData(req.user!.uid);
    res.json({ favourites: data.favourites });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load favourites.' });
  }
});

app.post('/api/user/favourites', requireAuth, async (req: AuthRequest, res) => {
  const schema = z.object({ productId: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Product ID required.' });
  try {
    const result = await toggleUserFavourite(req.user!.uid, parsed.data.productId);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Unable to update favourite.' });
  }
});

app.get('/api/user/saved-builds', requireAuth, async (req: AuthRequest, res) => {
  try {
    const data = await getUserDashboardData(req.user!.uid);
    res.json({ builds: data.savedBuilds });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load saved builds.' });
  }
});

app.post('/api/user/saved-builds', requireAuth, async (req: AuthRequest, res) => {
  const schema = z.object({
    name: z.string().trim().min(2).max(120),
    budgetInr: z.number().min(10000).max(2000000),
    primaryUsage: z.enum(['gaming', 'workstation', 'streaming', 'balanced']).default('gaming'),
    targetResolution: z.enum(['1080p', '1440p', '4k']).default('1080p'),
    slots: z.record(z.string(), z.string().nullable()),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid build payload.' });
  try {
    const all = await getAllEnrichedProducts();
    const map = new Map(all.map((p) => [p.id, p]));
    const resolved: Partial<Record<PcSlotKey, EnrichedProduct | null>> = {};
    for (const [k, v] of Object.entries(parsed.data.slots)) {
      resolved[k as PcSlotKey] = v ? map.get(v) ?? null : null;
    }
    const validation = validatePcBuild(resolved, parsed.data.budgetInr);
    const buildId = await saveUserPcBuild(req.user!.uid, {
      name: parsed.data.name,
      budgetInr: parsed.data.budgetInr,
      primaryUsage: parsed.data.primaryUsage,
      targetResolution: parsed.data.targetResolution,
      totalPriceInr: validation.totalPriceInr,
      estimatedWattage: validation.estimatedWattage,
      overallStatus: validation.overallStatus,
      slots: parsed.data.slots,
    });
    res.status(201).json({ id: buildId, validation });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Unable to save PC build.' });
  }
});

app.delete('/api/user/saved-builds/:id', requireAuth, async (req: AuthRequest, res) => {
  try {
    const deleted = await deleteUserPcBuild(req.user!.uid, req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Saved build not found.' });
    res.json({ deleted: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Unable to delete build.' });
  }
});

app.post('/api/affiliate/click', optionalAuth, async (req: AuthRequest, res) => {
  const schema = z.object({ productId: z.string().min(1), retailerId: z.string().min(1) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid click payload.' });
  await recordAffiliateClick(parsed.data.productId, parsed.data.retailerId, req.user?.uid ?? null);
  res.json({ recorded: true });
});

app.post('/api/newsletter', async (req, res) => {
  const schema = z.object({ email: z.string().trim().email('Please enter a valid email address') });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Please enter a valid email address.' });
  try {
    await subscribeNewsletter(parsed.data.email);
    res.json({ subscribed: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Unable to subscribe.' });
  }
});

// --- Admin Dashboard APIs (Admin RBAC Enforced) ---
app.get('/api/admin/dashboard', requireAdmin, async (_req: AuthRequest, res) => {
  try {
    const summary = await getAdminDashboardSummary();
    res.json(summary);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load admin overview.' });
  }
});

app.get('/api/admin/rules', requireAdmin, async (_req, res) => {
  try {
    const rules = await getCompatibilityRulesList();
    res.json({ rules });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to load rules.' });
  }
});

app.post('/api/admin/products', requireAdmin, async (req: AuthRequest, res) => {
  const parsed = AdminProductCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid product data.', details: parsed.error.flatten() });
  }
  try {
    const product = await createAdminProduct(
      { uid: req.user!.uid, email: req.user!.email ?? 'admin' },
      parsed.data
    );
    res.status(201).json({ product });
  } catch (error: any) {
    const status = error.message?.includes('Duplicate') ? 409 : 500;
    res.status(status).json({ error: error.message || 'Failed to create product.' });
  }
});

app.put('/api/admin/products/:id', requireAdmin, async (req: AuthRequest, res) => {
  const schema = z.object({
    priceInr: z.number().positive().max(2500000),
    availability: z.enum(['in_stock', 'limited_stock', 'out_of_stock', 'discontinued']),
    verified: z.boolean(),
    shortSummary: z.string().trim().min(5).max(320).optional(),
    specs: z.record(z.string(), z.any()).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Invalid product update payload.' });
  try {
    const product = await updateAdminProductPrice(
      { uid: req.user!.uid, email: req.user!.email ?? 'admin' },
      req.params.id,
      parsed.data
    );
    if (!product) return res.status(404).json({ error: 'Product not found.' });
    res.json({ product });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to update product.' });
  }
});

app.delete('/api/admin/products/:id', requireAdmin, async (req: AuthRequest, res) => {
  try {
    const deleted = await deleteAdminProduct(
      { uid: req.user!.uid, email: req.user!.email ?? 'admin' },
      req.params.id
    );
    if (!deleted) return res.status(404).json({ error: 'Product not found.' });
    res.json({ deleted: true });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to delete product.' });
  }
});

app.post('/api/admin/products/import-csv', requireAdmin, async (req: AuthRequest, res) => {
  const schema = z.object({ csvText: z.string().min(10).max(50000) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Provide CSV content with header row.' });

  const lines = parsed.data.csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return res.status(400).json({ error: 'CSV must include header row and at least one product row.' });
  }

  const created: string[] = [];
  const skipped: string[] = [];

  for (let i = 1; i < Math.min(lines.length, 30); i++) {
    const cols = lines[i].split(',').map((c) => c.trim());
    const [name, brand, categorySlug, priceStr, shortSummary] = cols;
    const priceInr = Number(priceStr);
    const rowValidation = AdminProductCreateSchema.safeParse({
      name,
      brand,
      categorySlug,
      priceInr,
      shortSummary: shortSummary || `${brand} ${name} imported via Admin CSV.`,
    });
    if (!rowValidation.success) {
      skipped.push(`Row ${i + 1}: invalid fields`);
      continue;
    }
    try {
      await createAdminProduct({ uid: req.user!.uid, email: req.user!.email ?? 'admin' }, rowValidation.data);
      created.push(name);
    } catch (err: any) {
      skipped.push(`Row ${i + 1} (${name}): ${err.message}`);
    }
  }

  res.json({ importedCount: created.length, created, skipped });
});

// --- JSON Export Download Endpoints ---
const EXPORT_ROOT = path.resolve(process.cwd(), 'json-export');
const PROJECT_BUNDLE_PATH = path.resolve(process.cwd(), 'project-files.json');
const MANIFEST_PATH = path.join(EXPORT_ROOT, 'manifest.json');
const ALLOWED_PUBLIC_DATASETS = new Set([
  'categories.json',
  'retailers.json',
  'compatibility-rules.json',
  'products.json',
  'product-specs.json',
  'benchmarks.json',
  'product-prices.json',
  'product-links.json',
  'articles.json',
]);

function readExportManifest(): any | null {
  if (!fs.existsSync(MANIFEST_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  } catch {
    return null;
  }
}

app.get('/api/export/datasets', (_req, res) => {
  const manifest = readExportManifest();
  if (!manifest) return res.status(404).json({ error: 'JSON export manifest not found.' });
  res.json({
    project: manifest.project,
    generatedAt: manifest.generatedAt,
    datasets: manifest.datasets,
  });
});

app.get('/api/export/catalog', (_req, res) => {
  const manifest = readExportManifest();
  if (!manifest) return res.status(404).json({ error: 'Catalog JSON export not found.' });
  const combined: Record<string, unknown> = {
    project: manifest.project,
    generatedAt: manifest.generatedAt,
    datasets: {},
  };
  const datasetsObj = combined.datasets as Record<string, unknown>;
  for (const filename of ALLOWED_PUBLIC_DATASETS) {
    const filePath = path.join(EXPORT_ROOT, 'data', filename);
    if (fs.existsSync(filePath)) {
      datasetsObj[filename.replace(/\.json$/, '')] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="techverse-catalog-data.json"');
  res.send(JSON.stringify(combined, null, 2));
});

app.get('/api/export/data/:name', (req, res) => {
  const name = req.params.name;
  if (!ALLOWED_PUBLIC_DATASETS.has(name)) {
    return res.status(404).json({ error: 'Dataset file not found.' });
  }
  const resolved = path.resolve(EXPORT_ROOT, 'data', name);
  if (!resolved.startsWith(path.join(EXPORT_ROOT, 'data') + path.sep) || !fs.existsSync(resolved)) {
    return res.status(404).json({ error: 'Dataset file not found.' });
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.sendFile(resolved);
});

app.get('/api/admin/export/manifest', requireAdmin, (_req: AuthRequest, res) => {
  const manifest = readExportManifest();
  if (!manifest) return res.status(404).json({ error: 'JSON export manifest not found.' });
  const bundleSizeBytes = fs.existsSync(PROJECT_BUNDLE_PATH) ? fs.statSync(PROJECT_BUNDLE_PATH).size : 0;
  res.json({ ...manifest, bundleSizeBytes });
});

app.get('/api/admin/export/project-files', requireAdmin, (_req: AuthRequest, res) => {
  if (!fs.existsSync(PROJECT_BUNDLE_PATH)) {
    return res.status(404).json({ error: 'project-files.json not found.' });
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="techverse-project-files.json"');
  res.sendFile(PROJECT_BUNDLE_PATH);
});

app.get('/api/admin/export/file', requireAdmin, (req: AuthRequest, res) => {
  const requested = typeof req.query.path === 'string' ? req.query.path : '';
  const manifest = readExportManifest();
  if (!manifest || !requested) {
    return res.status(400).json({ error: 'Invalid export file request.' });
  }
  const allowedPaths = new Set<string>([
    ...((manifest.convertedSourceFiles || []).map((f: any) => f.jsonPath) as string[]),
    ...Object.values(manifest.datasets || {}).map((d: any) => d.path as string),
  ]);
  if (!allowedPaths.has(requested)) {
    return res.status(404).json({ error: 'Requested export file is not in manifest.' });
  }
  const resolved = path.resolve(process.cwd(), requested);
  if (!resolved.startsWith(EXPORT_ROOT + path.sep) || !fs.existsSync(resolved)) {
    return res.status(404).json({ error: 'Export file not found.' });
  }
  const safeFilename = path.basename(resolved).replace(/[^a-zA-Z0-9._-]/g, '_');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
  res.sendFile(resolved);
});

// Return a JSON 404 for unknown API paths instead of letting the SPA fallback
// return index.html (which otherwise hides missing API routes during debugging).
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// --- Mount Vite Dev Middleware or Production Static Files ---
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TECHVERSE server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
