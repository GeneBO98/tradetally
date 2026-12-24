/**
 * The 11 GICS sectors and the rules that map what our data providers return
 * (industries, user-entered names, fund tickers) onto them.
 */

const SECTORS = [
  'Communication Services',
  'Consumer Discretionary',
  'Consumer Staples',
  'Energy',
  'Financials',
  'Health Care',
  'Industrials',
  'Information Technology',
  'Materials',
  'Real Estate',
  'Utilities'
];

const SECTOR_BY_KEY = new Map(SECTORS.map(sector => [sector.toLowerCase(), sector]));

// Names used by Finnhub (industry), Yahoo/FMP (Morningstar sectors) and by hand.
const ALIASES = {
  'Communication Services': ['communication', 'media', 'telecommunication', 'telecommunications', 'telecom'],
  'Consumer Discretionary': [
    'consumer cyclical', 'auto components', 'automobiles', 'distributors', 'diversified consumer services',
    'hotels, restaurants & leisure', 'leisure products', 'retail', 'textiles, apparel & luxury goods'
  ],
  'Consumer Staples': ['consumer defensive', 'beverages', 'consumer products', 'food products', 'tobacco'],
  Energy: [],
  Financials: ['financial', 'financial services', 'banking', 'insurance'],
  'Health Care': ['healthcare', 'biotechnology', 'life sciences tools & services', 'pharmaceuticals'],
  Industrials: [
    'industrial', 'aerospace & defense', 'airlines', 'building', 'commercial services & supplies', 'construction',
    'electrical equipment', 'industrial conglomerates', 'logistics & transportation', 'machinery', 'marine',
    'professional services', 'road & rail', 'trading companies & distributors', 'transportation infrastructure'
  ],
  // Finnhub's "Communications" is network equipment (Nokia, Ciena), not telecom or media.
  'Information Technology': ['technology', 'semiconductors', 'communications'],
  Materials: ['basic materials', 'chemicals', 'metals & mining', 'packaging', 'paper & forest'],
  'Real Estate': [],
  Utilities: []
};
for (const [sector, names] of Object.entries(ALIASES)) {
  for (const name of names) SECTOR_BY_KEY.set(name, sector);
}

// Yahoo and FMP return ~145 finer Morningstar industries ("Software -
// Infrastructure"). First match wins, so narrower patterns come first.
const INDUSTRY_PATTERNS = [
  [/^reit\b|real estate|mortgage reit/, 'Real Estate'],
  [/^utilities|utility|independent power/, 'Utilities'],
  [/^oil & gas|uranium|thermal coal/, 'Energy'],
  [/^banks?\b|^insurance|asset management|capital markets|credit services|financial|mortgage finance|shell compan/, 'Financials'],
  [/drug manufacturers|biotech|medical|health|diagnostics|pharmaceutical/, 'Health Care'],
  [/software|semiconductor|computer hardware|electronic|information technology|communication equipment|scientific & technical|^solar|^consumer electronics/, 'Information Technology'],
  [/telecom|entertainment|broadcasting|publishing|advertising|internet content|electronic gaming/, 'Communication Services'],
  [/beverages|tobacco|packaged foods|confectioners|farm products|food distribution|household|discount stores|grocery|education/, 'Consumer Staples'],
  [/packaging|auto |restaurants|apparel|footwear|luxury|leisure|lodging|resorts|gambling|home improvement|furnishings|internet retail|specialty retail|department stores|residential construction|travel services|recreational|personal services|textile/, 'Consumer Discretionary'],
  [/steel|gold|silver|copper|aluminum|metals|mining|chemicals|building materials|lumber|paper|agricultural inputs|coking coal/, 'Materials'],
  [/aerospace|airlines|airports|railroads|trucking|freight|shipping|machinery|building products|engineering|construction|conglomerates|waste|staffing|consulting|security & protection|rental|industrial|tools & accessories|electrical equipment|pollution|business services|metal fabrication/, 'Industrials']
];
// Morningstar industries whose keyword would match the wrong rule above.
const INDUSTRY_EXCEPTIONS = {
  'electronic gaming & multimedia': 'Communication Services',
  'health information services': 'Health Care',
  'education & training services': 'Consumer Discretionary',
  'packaging & containers': 'Materials',
  'metal fabrication': 'Industrials',
  'electrical equipment & parts': 'Industrials',
  'consulting services': 'Industrials'
};

/** A sector name, alias or provider industry as a GICS sector, or null. */
function toGicsSector(name) {
  const key = String(name || '').trim().toLowerCase().replace(/\s*[—–]\s*/g, ' - ');
  if (!key || key === 'n/a') return null;
  if (SECTOR_BY_KEY.has(key)) return SECTOR_BY_KEY.get(key);
  if (INDUSTRY_EXCEPTIONS[key]) return INDUSTRY_EXCEPTIONS[key];
  const match = INDUSTRY_PATTERNS.find(([pattern]) => pattern.test(key));
  return match ? match[1] : null;
}

// Funds that hold the S&P 500, spread across sectors with its weights.
const SP500_FUNDS = new Set(['SPY', 'VOO', 'IVV', 'SPLG', 'SPYM', 'VFIAX', 'VFINX', 'VINIX', 'FXAIX', 'SWPPX']);
// Broad US funds dominated by the same companies. Their sector mix is within a
// few points of the S&P 500, so its weights are used as an estimate.
const BROAD_US_FUNDS = new Set([
  'VTI', 'ITOT', 'SCHB', 'SPTM', 'VV', 'SCHX', 'IWB', 'IWV', 'VONE', 'VTHR',
  'VTSAX', 'FSKAX', 'SWTSX', 'FZROX', 'FNILX'
]);
const SECTOR_FUNDS = {
  'Communication Services': ['XLC', 'VOX', 'FCOM'],
  'Consumer Discretionary': ['XLY', 'VCR', 'FDIS', 'XRT', 'ITB', 'XHB'],
  'Consumer Staples': ['XLP', 'VDC', 'FSTA'],
  Energy: ['XLE', 'VDE', 'FENY', 'IYE', 'XOP', 'OIH'],
  Financials: ['XLF', 'VFH', 'FNCL', 'IYF', 'KRE', 'KBE'],
  'Health Care': ['XLV', 'VHT', 'FHLC', 'IYH', 'IBB', 'XBI'],
  Industrials: ['XLI', 'VIS', 'FIDU', 'ITA', 'XAR', 'JETS'],
  'Information Technology': ['XLK', 'VGT', 'FTEC', 'SMH', 'SOXX', 'IGV'],
  Materials: ['XLB', 'VAW', 'FMAT', 'GDX', 'GDXJ'],
  'Real Estate': ['XLRE', 'VNQ', 'FREL', 'IYR', 'SCHH'],
  Utilities: ['XLU', 'VPU', 'FUTY', 'IDU']
};
const SECTOR_BY_FUND = new Map(
  Object.entries(SECTOR_FUNDS).flatMap(([sector, symbols]) => symbols.map(symbol => [symbol, sector]))
);

// Bonds, cash, metals and crypto held through a fund. Not stocks, so they have
// no sector and say nothing about how well stock sectors were matched.
const NON_STOCK_FUNDS = new Set([
  'SGOV', 'BIL', 'SHV', 'SHY', 'VGSH', 'IEF', 'TLT', 'TFLO', 'USFR', 'JPST', 'BND', 'AGG', 'BNDX', 'LQD', 'HYG', 'TIP',
  'VBTLX', 'FXNAX', 'VMFXX', 'SPAXX', 'SWVXX', 'GLD', 'GLDM', 'IAU', 'SLV', 'IBIT', 'FBTC', 'ETHA'
]);

/** Share classes are written BRK.B, BRK-B or BRK/B depending on the source. */
function normalizeTicker(symbol) {
  return String(symbol || '').trim().toUpperCase().replace(/[-/ ]/g, '.');
}

module.exports = { SECTORS, SP500_FUNDS, BROAD_US_FUNDS, SECTOR_BY_FUND, NON_STOCK_FUNDS, toGicsSector, normalizeTicker };
