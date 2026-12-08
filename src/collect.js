// Collecte des offres publiées par les entreprises elles-mêmes, via les flux publics
// de leurs outils de recrutement (SmartRecruiters, Greenhouse, Lever, Recruitee).
// Ces flux sont prévus pour être lus par des tiers : pas de contournement, pas de scraping de jobboards.
// Une passe par jour, découpée en petites étapes (limites du plan gratuit), offres gardées 3 jours après disparition.

export const BOARDS = [
  // SmartRecruiters (filtrées sur la France, paginées par 100)
  ['sr', 'alten'], ['sr', 'assystem'], ['sr', 'devoteam'], ['sr', 'courir'], ['sr', 'smcp'], ['sr', 'conforama'],
  ['sr', 'accor'], ['sr', 'lapeyre'], ['sr', 'boulanger'], ['sr', 'kiabi'], ['sr', 'ubisoft2'], ['sr', 'primark'],
  ['sr', 'sixt'], ['sr', 'galerieslafayette'], ['sr', 'believe'], ['sr', 'jobteaser'], ['sr', 'lvmh'], ['sr', 'gameloft'],
  ['sr', 'bricomarche'], ['sr', 'ecovadis'], ['sr', 'lafourchette'], ['sr', 'intermarche'], ['sr', 'darty'],
  // ESN, conseil, audit et finance
  ['sr', 'scalian'], ['sr', 'talan'], ['sr', 'mazars'], ['sr', 'sia'], ['sr', 'altersolutions'], ['sr', 'octotechnology'], ['sr', 'meilleurtaux'],
  // Greenhouse
  ['gh', 'datadog'], ['gh', 'mirakl'], ['gh', 'algolia'], ['gh', 'deliveroo'], ['gh', 'shifttechnology'], ['gh', 'ivalua'],
  ['gh', 'dataiku'], ['gh', 'platformsh'], ['gh', 'thefork'], ['gh', 'sumup'], ['gh', 'airbnb'], ['gh', 'stripe'],
  // Lever
  ['lv', 'theodo'], ['lv', 'pigment'], ['lv', 'scaleway'], ['lv', 'swile'], ['lv', 'heetch'], ['lv', 'brevo'],
  ['lv', 'vestiairecollective'], ['lv', 'contentsquare'], ['lv', 'agicap'], ['lv', 'blablacar'], ['lv', 'didomi'], ['lv', 'veepee'],
  ['lv', 'ippon'], ['lv', 'sfeir'], ['lv', 'margo-group'], ['lv', 'younited'],
  ['gh', 'artefact'],
  // Recruitee
  ['rc', 'matera'], ['rc', 'pretamanger'], ['rc', 'ibanfirst'], ['rc', 'bunq'],
];

const STEPS_PER_RUN = 15;   // appels HTTP + requêtes D1 restent sous la limite de 50 par exécution
const KEEP_DAYS = 3;

export const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const strip = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'").replace(/\s+/g, ' ').trim();
const unescape = (s) => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const IDF_CP = /^(75|77|78|91|92|93|94|95)/;
const IDF_TXT = /[iî]le[- ]de[- ]france|\bparis\b|la d[ée]fense|boulogne|nanterre|saint[- ]denis|montreuil|issy|levallois|neuilly|courbevoie|puteaux|clichy|saint[- ]ouen|ivry|vincennes|cr[ée]teil|versailles|massy|rungis|roissy|cergy|[ée]vry|marne[- ]la[- ]vall[ée]e|noisy|guyancourt|v[ée]lizy|rueil|argenteuil|vitry|aubervilliers|pantin|bobigny|saint[- ]quentin[- ]en[- ]yvelines|velizy|orly|melun|meaux|chessy|serris|bagnolet|malakoff|montrouge|gennevilliers|colombes|asni[èe]res|suresnes|saint[- ]cloud|s[èe]vres|meudon|clamart|antony|palaiseau|saclay|les ulis|torcy|lognes|bussy/i;
const FR_TXT = /\bfrance\b|\bparis\b|\blyon\b|marseille|\blille\b|bordeaux|nantes|toulouse|rennes|\bnice\b|strasbourg|montpellier|grenoble|sophia[- ]antipolis|aix[- ]en[- ]provence/i;
export const isIdf = (loc, cp) => (cp ? IDF_CP.test(String(cp)) : false) || IDF_TXT.test(loc || '');

const RC_TYPES = { fulltime_permanent: 'CDI', parttime_permanent: 'CDI temps partiel', fulltime_fixed_term: 'CDD', parttime_fixed_term: 'CDD temps partiel', internship: 'Stage', apprenticeship: 'Alternance', traineeship: 'Stage', freelance: 'Freelance', temporary: 'Intérim' };

// Un appel = une page d'un tableau. Renvoie { jobs, next } (next = offset suivant ou null).
async function fetchPage(kind, slug, offset) {
  const get = async (url) => {
    const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'AlerteEmploi/1.0 (+https://emploi.pdfgratuit.com)' } });
    if (!r.ok) throw new Error(`${kind}/${slug} ${r.status}`);
    return r.json();
  };
  if (kind === 'sr') {
    const j = await get(`https://api.smartrecruiters.com/v1/companies/${slug}/postings?country=fr&limit=100&offset=${offset}`);
    const jobs = (j.content || []).map((p) => {
      const l = p.location || {};
      const cf = (p.customField || []).find((f) => /contrat|contract/i.test(f.fieldLabel || ''));
      return {
        id: 'SR' + p.id, company: p.company?.name || slug, title: strip(p.name),
        descr: [p.company?.name, p.function?.label, p.department?.label, p.experienceLevel?.label].filter(Boolean).join(' – '),
        loc: l.fullLocation || [l.city, l.region].filter(Boolean).join(', '), idf: isIdf(`${l.city} ${l.region}`, l.postalCode),
        contract: cf?.valueLabel || p.typeOfEmployment?.label || '', url: `https://jobs.smartrecruiters.com/${p.company?.identifier || slug}/${p.id}`,
        posted: p.releasedDate,
      };
    });
    const next = offset + 100 < (j.totalFound || 0) ? offset + 100 : null;
    return { jobs, next };
  }
  if (kind === 'gh') {
    const j = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`);
    const jobs = (j.jobs || []).filter((p) => FR_TXT.test(p.location?.name || '') || (p.offices || []).some((o) => FR_TXT.test(o.location || ''))).map((p) => {
      const loc = p.location?.name || '';
      return {
        id: 'GH' + p.id, company: p.company_name || slug, title: strip(p.title), descr: strip(unescape(p.content)).slice(0, 1200),
        loc, idf: isIdf(loc + ' ' + (p.offices || []).map((o) => o.location).join(' ')), contract: '',
        url: p.absolute_url, posted: p.first_published || p.updated_at,
      };
    });
    return { jobs, next: null };
  }
  if (kind === 'lv') {
    const j = await get(`https://api.lever.co/v0/postings/${slug}?mode=json`);
    const jobs = (Array.isArray(j) ? j : []).filter((p) => p.country === 'FR' || FR_TXT.test(p.categories?.location || '')).map((p) => {
      const loc = p.categories?.location || '';
      return {
        id: 'LV' + p.id, company: slug[0].toUpperCase() + slug.slice(1), title: strip(p.text), descr: strip(p.descriptionPlain || p.openingPlain).slice(0, 1200),
        loc, idf: isIdf(loc), contract: p.categories?.commitment || '', url: p.hostedUrl, posted: new Date(p.createdAt || Date.now()).toISOString(),
      };
    });
    return { jobs, next: null };
  }
  if (kind === 'rc') {
    const j = await get(`https://${slug}.recruitee.com/api/offers/`);
    const jobs = (j.offers || []).filter((p) => p.country_code === 'FR').map((p) => ({
      id: 'RC' + p.id, company: p.company_name || slug, title: strip(p.title), descr: strip(p.description).slice(0, 1200),
      loc: p.location || p.city || '', idf: isIdf(p.location || p.city, p.postal_code), contract: RC_TYPES[p.employment_type_code] || '',
      url: p.careers_url, posted: new Date(String(p.published_at || p.created_at).replace(' UTC', 'Z').replace(' ', 'T')).toISOString(),
    }));
    return { jobs, next: null };
  }
  return { jobs: [], next: null };
}

// Enregistre une page en une seule requête (JSON + json_each : pas de limite de paramètres).
async function save(env, jobs, day) {
  for (let i = 0; i < jobs.length; i += 60) {
    const rows = jobs.slice(i, i + 60).map((o) => ({ ...o, idf: o.idf ? 1 : 0, norm: norm(o.title + ' ' + o.company), posted: (o.posted || '').slice(0, 10) || day }));
    await env.DB.prepare(`INSERT INTO jobs (id, company, title, descr, loc, idf, contract, url, posted, seen, norm)
      SELECT json_extract(value,'$.id'), json_extract(value,'$.company'), json_extract(value,'$.title'), json_extract(value,'$.descr'),
             json_extract(value,'$.loc'), json_extract(value,'$.idf'), json_extract(value,'$.contract'), json_extract(value,'$.url'),
             json_extract(value,'$.posted'), ?2, json_extract(value,'$.norm')
      FROM json_each(?1) WHERE true
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, descr=excluded.descr, loc=excluded.loc, idf=excluded.idf, contract=excluded.contract, url=excluded.url, seen=excluded.seen, norm=excluded.norm`)
      .bind(JSON.stringify(rows), day).run();
  }
}

// Une étape de la passe du jour ; s'arrête quand tous les tableaux ont été lus.
export async function collect(env) {
  const day = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare('SELECT data FROM cache WHERE k = ?').bind('collect').first();
  let st = row ? JSON.parse(row.data) : {};
  if (st.day !== day) st = { day, i: 0, off: 0, n: 0, errors: [] };
  if (st.done) return st;
  for (let steps = 0; steps < STEPS_PER_RUN && st.i < BOARDS.length; steps++) {
    const [kind, slug] = BOARDS[st.i];
    try {
      const { jobs, next } = await fetchPage(kind, slug, st.off);
      if (jobs.length) await save(env, jobs, day);
      st.n += jobs.length;
      if (next !== null) st.off = next; else { st.i++; st.off = 0; }
    } catch (e) {
      st.errors.push(String(e.message || e).slice(0, 80));
      st.i++; st.off = 0;
    }
  }
  if (st.i >= BOARDS.length) {
    st.done = true;
    await env.DB.prepare(`DELETE FROM jobs WHERE seen < date('now', '-${KEEP_DAYS} days')`).run();
  }
  await env.DB.prepare('INSERT OR REPLACE INTO cache (k, day, data) VALUES (?,?,?)').bind('collect', '9999-12-31', JSON.stringify(st)).run();
  return st;
}

// Recherche dans les offres collectées. u = { metier, lieu ('IDF' ou ''), contrat }
const STOP = new Set(['des', 'les', 'une', 'pour', 'avec', 'dans', 'sur', 'aux', 'h/f', 'f/h']);
export const CONTRACT_RE = { CDI: /\bCDI\b|permanent/i, CDD: /\bCDD\b|fixed/i, MIS: /int[ée]rim|temporary|temporaire/i };
export async function searchLocal(env, u, days = 7, limit = 100) {
  const words = norm(u.metier).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)).slice(0, 4)
    .map((w) => w.slice(0, Math.max(4, w.length - 2)));
  if (!words.length) return [];
  const where = [`(${words.map(() => 'norm LIKE ?').join(' OR ')})`, `posted >= date('now', ?)`];
  const args = [...words.map((w) => `%${w}%`), `-${days} days`];
  if (u.lieu === 'IDF') where.push('idf = 1');
  const { results } = await env.DB.prepare(`SELECT * FROM jobs WHERE ${where.join(' AND ')} ORDER BY posted DESC LIMIT ${limit * 2}`).bind(...args).all();
  const want = CONTRACT_RE[u.contrat];
  return results
    .filter((o) => !want || !o.contract || want.test(o.contract + ' ' + o.title) || !Object.values(CONTRACT_RE).some((re) => re.test(o.contract)))
    .slice(0, limit)
    .map((o) => ({
      id: o.id, url: o.url, intitule: o.title, description: o.descr, dateCreation: o.posted,
      entreprise: { nom: o.company }, lieuTravail: { libelle: o.loc }, typeContratLibelle: o.contract, source: 'sites carrières des entreprises',
    }));
}
