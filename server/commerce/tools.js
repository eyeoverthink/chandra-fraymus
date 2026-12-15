import { heart } from '../fraymus-tools.js';
import { createCommerceIntel } from './shared.js';
import { claimsToolDefinition } from './claims-check.js';
import {
  runContentCommercePipeline,
  runResearcher,
  runCreator,
  runReviewer,
  runShopifyPublish,
} from './pipeline.js';
import { runApparelPipeline, runTrendScout, runDesigner, runPrintifyPush } from './apparel-pipeline.js';
import { runMysteryShopperPipeline, runShopperAgent } from './mystery-shopper.js';
import { runStoreFixerPipeline, runPageGenerator, runCollectionOrganizer, runDescriptionEnhancer, runPriceAdjuster } from './store-fixer.js';

const string = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const object = (properties, required = []) => ({ type: 'object', properties, required });

// network: 'external' (red-team r4 V-3, 2026-12-07) marks the tools whose code sends requests to outside services
// (DuckDuckGo, Shopify, Printify); test/tool-egress-classification.test.js checks the label against the code.
export function createCommerceTools({ memoryBridge } = {}) {
  const intel = createCommerceIntel(memoryBridge, heart);
  return [
    claimsToolDefinition(),
    {
      name: 'commerce.research', network: 'external',
      group: 'commerce',
      risk: 'safe',
      description: 'Research a topic using web search and YouTube outlier data. Returns a structured brief with demand signals, keywords, and content ideas.',
      parameters: object({
        topic: string(500, { description: 'The topic or niche to research' }),
        contentType: string(20, { enum: ['product', 'blog', 'both'], description: 'Type of content to create' }),
        sources: string(20, { enum: ['web', 'youtube', 'both'], description: 'Data sources to use' }),
      }, ['topic']),
      execute: async ({ args }) => runResearcher(args),
    },
    {
      name: 'commerce.create_content',
      group: 'commerce',
      risk: 'safe',
      description: 'Generate product listings and/or blog posts from a research brief. Pass the output of commerce.research as input.',
      parameters: object({
        brief: { type: 'object', description: 'Research brief from commerce.research' },
        topic: string(500),
        contentType: string(20, { enum: ['product', 'blog', 'both'] }),
      }, ['brief', 'topic']),
      execute: async ({ args }) => runCreator(args),
    },
    {
      name: 'commerce.review',
      group: 'commerce',
      risk: 'safe',
      description: 'QA-review generated content for grammar, SEO, and commerce readiness. Pass the output of commerce.create_content.',
      parameters: object({
        content: { type: 'object', description: 'Content from commerce.create_content' },
        topic: string(500),
      }, ['content', 'topic']),
      execute: async ({ args }) => runReviewer(args),
    },
    {
      name: 'commerce.publish_shopify', network: 'external',
      group: 'commerce',
      risk: 'approval',
      description: 'Publish approved content to Shopify as draft products and/or blog articles. Requires SHOPIFY_ACCESS_TOKEN and SHOPIFY_STORE_DOMAIN env vars.',
      parameters: object({
        finalContent: { type: 'object', description: 'Approved content to publish' },
        approved: { type: 'boolean' },
        runId: string(100),
        topic: string(500),
      }, ['finalContent']),
      execute: async ({ args }) => runShopifyPublish({ ...args, approved: args.approved !== false }),
    },
    {
      name: 'commerce.full_pipeline', network: 'external',
      group: 'commerce',
      risk: 'approval',
      description: 'Run the full content-to-commerce pipeline: Research → Create → Review → Log → Shopify. One-shot execution of all 5 stages.',
      parameters: object({
        topic: string(500, { description: 'The topic or niche' }),
        contentType: string(20, { enum: ['product', 'blog', 'both'] }),
        sources: string(20, { enum: ['web', 'youtube', 'both'] }),
        autoPublish: { type: 'boolean', description: 'Auto-publish to Shopify if approved (default true)' },
      }, ['topic']),
      execute: async ({ args }) => runContentCommercePipeline(args, { autoPublish: args.autoPublish, intel }),
    },

    // ── Apparel Pipeline Tools ──────────────────────────────────
    {
      name: 'apparel.trend_scout', network: 'external',
      group: 'apparel',
      risk: 'safe',
      description: 'Scan trends from Outlier Board + web for apparel design inspiration. Returns trend data with recommended products.',
      parameters: object({
        niche: string(200, { description: 'Apparel niche (e.g. streetwear, tech culture)' }),
        season: string(50, { description: 'Target season (e.g. summer 2026, all-season)' }),
        productTypes: { type: 'array', items: { type: 'string' }, description: 'Product types to consider' },
      }),
      execute: async ({ args }) => runTrendScout(args),
    },
    {
      name: 'apparel.design',
      group: 'apparel',
      risk: 'safe',
      description: 'Generate detailed product listings from trend scout data. Produces titles, descriptions, variants, and design specs.',
      parameters: object({
        recommended_products: { type: 'array', items: { type: 'object' }, description: 'Products from trend scout' },
      }, ['recommended_products']),
      execute: async ({ args }) => runDesigner(args),
    },
    {
      name: 'apparel.printify_push', network: 'external',
      group: 'apparel',
      risk: 'approval',
      description: 'Push designed products to Printify for print-on-demand fulfillment. Requires PRINTIFY_ACCESS_TOKEN.',
      parameters: object({
        products: { type: 'array', items: { type: 'object' }, description: 'Designed products to push' },
      }, ['products']),
      execute: async ({ args }) => runPrintifyPush(args),
    },
    {
      name: 'apparel.full_pipeline', network: 'external',
      group: 'apparel',
      risk: 'approval',
      description: 'Run the full apparel pipeline: Trend Scout → Designer → Printify → Shopify Sync → Pricing. Creates apparel products end-to-end.',
      parameters: object({
        niche: string(200, { description: 'Apparel niche' }),
        season: string(50),
        productTypes: { type: 'array', items: { type: 'string' } },
      }),
      execute: async ({ args }) => runApparelPipeline(args, { intel }),
    },

    // ── Mystery Shopper Tools ───────────────────────────────────
    {
      name: 'shopper.audit', network: 'external',
      group: 'shopper',
      risk: 'safe',
      callGated: true, approvalWhen: args => !!args.autoApply,   // autoApply writes fixes to the live store
      description: 'Run all 4 mystery shopper agents against the store: Shopper → UX Auditor → Price Analyst → Report. Returns a full store audit. With autoApply it also changes the live store, which waits for a person to approve.',
      parameters: object({
        storeUrl: string(500, { description: 'Store URL to audit (defaults to configured store)' }),
        autoApply: { type: 'boolean', description: 'Auto-apply safe fixes' },
      }),
      execute: async ({ args }) => runMysteryShopperPipeline(args, { autoApply: args.autoApply, intel }),
    },
    {
      name: 'shopper.browse',
      group: 'shopper',
      risk: 'safe',
      description: 'Run the mystery shopper agent alone to evaluate the store from a customer perspective.',
      parameters: object({
        storeUrl: string(500),
      }),
      execute: async ({ args }) => runShopperAgent(args),
    },

    // ── Store Fixer Tools ──────────────────────────────────────
    {
      name: 'fixer.generate_pages',
      group: 'fixer',
      risk: 'safe',
      description: 'Generate missing store pages (About, FAQ, Size Guide, Returns, Contact) using AI with brand voice.',
      parameters: object({
        missing_pages: { type: 'array', items: { type: 'string' }, description: 'Pages to generate' },
      }),
      execute: async ({ args }) => runPageGenerator(args),
    },
    {
      name: 'fixer.organize_collections',
      group: 'fixer',
      risk: 'approval',   // creates collections, a menu and tag changes in the live store
      description: 'Create a smart collection structure with navigation menu and product tag updates in the live store for better discovery. Waits for a person to approve.',
      parameters: object({
        collections: { type: 'object', description: 'Current collection issues from audit' },
        product_discovery: { type: 'object', description: 'Product discovery issues from audit' },
      }),
      execute: async ({ args }) => runCollectionOrganizer(args),
    },
    {
      name: 'fixer.enhance_descriptions',
      group: 'fixer',
      risk: 'safe',
      description: 'Generate enhanced product description templates for all product categories with SEO optimization.',
      parameters: object({
        product_presentation: { type: 'object', description: 'Product presentation issues from audit' },
      }),
      execute: async ({ args }) => runDescriptionEnhancer(args),
    },
    {
      name: 'fixer.adjust_prices',
      group: 'fixer',
      risk: 'approval',
      description: 'Calculate optimal price adjustments for underpriced products to hit 55-60% margin targets.',
      parameters: object({
        margin_analysis: { type: 'array', items: { type: 'object' }, description: 'Margin analysis from price analyst' },
      }),
      execute: async ({ args }) => runPriceAdjuster(args),
    },
    {
      name: 'fixer.full_pipeline', network: 'external',
      group: 'fixer',
      risk: 'approval',
      description: 'Run the full store fixer pipeline: Pages → Collections → Descriptions → Prices → Apply. Generates and queues all fixes from an audit report.',
      parameters: object({
        auditReport: { type: 'object', description: 'Full mystery shopper audit report' },
        draft: { type: 'boolean', description: 'Create pages as drafts (default false)' },
      }),
      execute: async ({ args }) => runStoreFixerPipeline(args.auditReport || args, { draft: args.draft, intel }),
    },
  ];
}
