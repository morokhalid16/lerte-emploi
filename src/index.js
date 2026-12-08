// Alerte emploi : inscription (CV lu dans le navigateur), confirmation par e-mail,
// envoi quotidien des 10 offres les plus proches du CV (Adzuna, Jooble, sites carrières des entreprises).
//
// Liaisons (wrangler.jsonc) : DB (D1), AI (Workers AI), ASSETS (public/).
// Secrets (Cloudflare → Worker → Settings → Variables and Secrets). Sources d'offres (au moins une) :
//   ADZUNA_APP_ID, ADZUNA_APP_KEY   (developer.adzuna.com)
//   JOOBLE_KEY                      (fr.jooble.org/api/about, clé France, facultatif)
//   FT_CLIENT_ID, FT_CLIENT_SECRET  (francetravail.io, API « Offres d'emploi v2 », facultatif)
// Envoi des e-mails (un des deux) :
//   MAILERSEND_KEY                  (mailersend.com → Integrations → API tokens)
//   BREVO_KEY                       (brevo.com → SMTP & API → clé API)
//   SENDER_EMAIL                    (adresse expéditrice d'un domaine vérifié chez le prestataire)

import { collect, searchLocal, BOARDS } from './collect.js';

const COLLECT_CRON = '*/15 1-3 * * *';   // doit correspondre à wrangler.jsonc
const SITE = 'https://emploi.pdfgratuit.com';
const BRAND = 'Alerte Emploi';
const EMB_MODEL = '@cf/baai/bge-m3';     // embeddings multilingues (français)
const LLM_MODELS = ['@cf/meta/llama-3.1-8b-instruct', '@cf/meta/llama-3.3-70b-instruct-fp8-fast']; // métier lu dans le CV (à l'inscription) ; le 2e sert de secours
const USERS_PER_RUN = 3;                 // limite de 50 sous-requêtes / requêtes D1 par exécution (plan gratuit)
const OFFERS_PER_USER = 100;
const CONTRATS = ['', 'CDI', 'CDD', 'MIS', 'STAGE', 'ALT'];
const CONTRAT_LABEL = { CDI: 'CDI', CDD: 'CDD', MIS: 'Intérim', STAGE: 'Stage', ALT: 'Alternance' };
const CONTRAT_WORDS = { STAGE: /\bstag(e|iaire)s?\b/i, ALT: /altern|apprenti|contrat (de )?pro/i };

export default {
  async fetch(req, env, ctx) {
    await schema(env);
    const url = new URL(req.url);
    try {
      if (url.pathname === '/api/metier' && req.method === 'POST') return await detectMetier(req, env);
      if (url.pathname === '/api/signup' && req.method === 'POST') return await signup(req, env);
      if (url.pathname === '/confirm') return await confirm(url, env, ctx);
      if (url.pathname === '/unsub') return await unsub(url, env, req);
      if (url.pathname === '/api/status') return await status(env);
      if (url.pathname === '/api/offres') return await apiOffres(url, env);
      if (url.pathname === '/api/collect') return json(await collect(env));
    } catch (e) {
      console.error(e);
      // Étape et raison courte (sans secret) pour pouvoir diagnostiquer
      return json({ ok: false, error: `Erreur du serveur (étape : ${e.step || 'inconnue'}). Réessayez dans quelques minutes.`, detail: String(e.message || e).slice(0, 220) }, 500);
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(event, env, ctx) {
    await schema(env);
    if (event.cron === COLLECT_CRON) await collect(env);
    else await dailyRun(env);
  },
};

// ---------- Base de données (créée automatiquement)
let ready = false;
async function schema(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      metier TEXT NOT NULL,
      dept TEXT,
      lieu TEXT,
      contrat TEXT,
      vec TEXT NOT NULL,
      token TEXT NOT NULL,
      confirmed INTEGER DEFAULT 0,
      created TEXT NOT NULL,
      last_sent TEXT
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, day TEXT NOT NULL, data TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, company TEXT, title TEXT, descr TEXT, loc TEXT, idf INTEGER, contract TEXT, url TEXT, posted TEXT, seen TEXT, norm TEXT)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS jobs_posted ON jobs (posted)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS sent (user_id INTEGER NOT NULL, offer_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (user_id, offer_id))`),
  ]);
  ready = true;
}

// ---------- Étape 1 : poste lu dans le CV, proposé à la personne qui le valide ou le corrige
const checkMetier = (m) => { m = clean(m, 60).replace(/[<>"]/g, ''); return /\p{L}{2,}/u.test(m) ? m : ''; };
async function detectMetier(req, env) {
  const b = await req.json().catch(() => ({}));
  const cv = clean(b.cv, 12000);
  if (cv.length < 200) return json({ ok: false, error: "Nous n'avons pas pu lire assez de texte dans ce CV. Utilisez un PDF avec du texte (pas une photo scannée)." }, 400);
  let metier = '';
  for (const model of LLM_MODELS) { metier = await guessMetier(env, cv, model); if (metier) break; }
  if (!metier && lastAiError) return json({ ok: false, error: 'Erreur du serveur (étape : IA, lecture du métier). Réessayez dans quelques minutes.', detail: lastAiError.slice(0, 220) }, 500);
  return json({ ok: true, metier });   // vide si rien trouvé : la personne le saisit
}

// ---------- Étape 2 : inscription avec le poste validé
async function signup(req, env) {
  const b = await req.json().catch(() => ({}));
  const email = String(b.email || '').trim().toLowerCase();
  const cv = clean(b.cv, 12000);
  let metier = '';
  const lieu = b.zone === 'IDF' ? 'IDF' : '';   // Île-de-France ou toute la France
  const dept = '';
  const contrat = CONTRATS.includes(b.contrat) ? b.contrat : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 120) return json({ ok: false, error: 'Adresse e-mail invalide.' }, 400);
  if (cv.length < 200) return json({ ok: false, error: "Nous n'avons pas pu lire assez de texte dans ce CV. Utilisez un PDF avec du texte (pas une photo scannée)." }, 400);
  if (b.consent !== true) return json({ ok: false, error: 'Merci d\'accepter la politique de confidentialité.' }, 400);

  // Métier : celui validé (ou corrigé) par la personne ; à défaut, déduit du CV
  metier = checkMetier(b.metier);
  if (!metier && b.metier) return json({ ok: false, error: 'Indiquez un intitulé de poste valide (ex. « Comptable », « Vendeur »).' }, 400);
  if (!metier) for (const model of LLM_MODELS) { metier = await guessMetier(env, cv, model); if (metier) break; }
  if (!metier && lastAiError) return json({ ok: false, error: "Erreur du serveur (étape : IA, lecture du métier). Réessayez dans quelques minutes.", detail: lastAiError.slice(0, 220) }, 500);
  if (!metier) return json({ ok: false, error: "Nous n'avons pas réussi à trouver le poste recherché dans votre CV. Ajoutez l'intitulé du poste en haut du CV (ex. « Comptable », « Développeur web ») puis réessayez." }, 400);

  // Empreinte du CV : seul ce vecteur est conservé, jamais le texte du CV.
  const [vec] = await step('IA (empreinte du CV)', () => embed(env, [`Métier recherché : ${metier}\n${cv}`]));
  const token = rand();
  const now = new Date().toISOString();
  const existing = await step('base de données', () => env.DB.prepare('SELECT id, confirmed FROM users WHERE email = ?').bind(email).first());
  let userId = existing?.id;
  if (existing) {
    await env.DB.prepare('UPDATE users SET metier=?, dept=?, lieu=?, contrat=?, vec=?, token=? WHERE id=?').bind(metier, dept || '', lieu, contrat, JSON.stringify(vec), token, existing.id).run();
  } else {
    userId = (await env.DB.prepare('INSERT INTO users (email, metier, dept, lieu, contrat, vec, token, created) VALUES (?,?,?,?,?,?,?,?) RETURNING id').bind(email, metier, dept || '', lieu, contrat, JSON.stringify(vec), token, now).first()).id;
  }
  const profil = { metier, lieu, dept, contrat, vec };
  if (existing && existing.confirmed) return json({ ok: true, metier, offres: await instantOffers(env, userId, profil), message: `Votre profil a été mis à jour (métier : ${metier}). Vous continuerez à recevoir vos offres chaque matin.` });
  await step('envoi de l\'e-mail', () => sendMail(env, email, `Confirmez votre inscription à ${BRAND}`, mailLayout(`
    <p>Bonjour,</p>
    <p>Vous (ou quelqu'un utilisant votre adresse) avez demandé à recevoir chaque matin les offres d'emploi les plus proches de votre CV, pour le métier : <strong>${esc(metier)}</strong>${contrat ? ' (' + CONTRAT_LABEL[contrat] + ')' : ''}. Pour changer de poste plus tard, réinscrivez-vous simplement avec la même adresse.</p>
    <p style="margin:24px 0"><a href="${SITE}/confirm?t=${token}" style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">Confirmer mon inscription</a></p>
    <p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail : vos données seront supprimées automatiquement sous 7 jours.</p>`, token), token));
  const offres = await instantOffers(env, userId, profil);
  return json({ ok: true, metier, offres, message: `Poste : ${metier}.${offres.length ? ' Vos offres du moment sont juste en dessous.' : ''} Pour recevoir les nouvelles chaque matin, ouvrez l'e-mail que nous venons de vous envoyer et cliquez sur « Confirmer mon inscription ».` });
}

async function confirm(url, env, ctx) {
  const t = url.searchParams.get('t') || '';
  const u = await env.DB.prepare('SELECT * FROM users WHERE token = ?').bind(t).first();
  if (!u) return page('Lien invalide', '<p>Ce lien n\'est plus valide. Il a peut-être déjà été utilisé, ou l\'inscription a été supprimée.</p>');
  if (u.confirmed) return page('Inscription déjà confirmée', '<p>Votre inscription est déjà active : vous recevez vos offres chaque matin.</p>');
  await env.DB.prepare('UPDATE users SET confirmed = 1 WHERE id = ?').bind(u.id).run();
  // Premier envoi tout de suite, en arrière-plan (la page s'affiche sans attendre)
  ctx.waitUntil(firstSend(env, { ...u, confirmed: 1 }));
  return page('Inscription confirmée', '<p>C\'est confirmé ! Vos premières offres arrivent par e-mail <strong>dans quelques minutes</strong> (pensez à regarder dans les spams). Ensuite, vous les recevrez chaque matin.</p>');
}

async function firstSend(env, u) {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const token = env.FT_CLIENT_ID ? await ftToken(env).catch((e) => (console.error(e), null)) : null;
    await sendForUser(env, u, token, today);
  } catch (e) {
    console.error('firstSend', u.id, e.message);
  }
  await env.DB.prepare('UPDATE users SET last_sent = ? WHERE id = ?').bind(today, u.id).run();
}

async function unsub(url, env, req) {
  const t = url.searchParams.get('t') || '';
  // GET : page de confirmation ; POST : suppression (évite les désinscriptions par les antivirus qui suivent les liens)
  if (req.method === 'POST') {
    const u = await env.DB.prepare('SELECT id FROM users WHERE token = ?').bind(t).first();
    if (u) await env.DB.batch([env.DB.prepare('DELETE FROM sent WHERE user_id = ?').bind(u.id), env.DB.prepare('DELETE FROM users WHERE id = ?').bind(u.id)]);
    return page('Désinscription effectuée', '<p>Vous ne recevrez plus d\'e-mails. Toutes vos données ont été supprimées.</p>');
  }
  return page('Se désinscrire', `<p>Vous ne recevrez plus d'offres et toutes vos données (e-mail, métier, empreinte du CV) seront supprimées.</p>
    <form method="post"><button class="btn" type="submit">Me désinscrire et supprimer mes données</button></form>`);
}

// ---------- Envoi quotidien
async function dailyRun(env) {
  const today = new Date().toISOString().slice(0, 10);
  // Nettoyage : inscriptions non confirmées depuis plus de 7 jours
  await env.DB.prepare("DELETE FROM users WHERE confirmed = 0 AND created < datetime('now', '-7 days')").run();
  await env.DB.prepare('DELETE FROM cache WHERE day < ?').bind(today).run();
  await env.DB.prepare('DELETE FROM sent WHERE user_id NOT IN (SELECT id FROM users)').run();
  const { results: users } = await env.DB.prepare('SELECT * FROM users WHERE confirmed = 1 AND (last_sent IS NULL OR last_sent < ?) ORDER BY id LIMIT ?').bind(today, USERS_PER_RUN).all();
  if (!users.length) return;
  const token = env.FT_CLIENT_ID ? await ftToken(env).catch((e) => (console.error(e), null)) : null;
  for (const u of users) {
    try {
      await sendForUser(env, u, token, today);
    } catch (e) {
      console.error('user', u.id, e.message);
    }
    // Marqué traité même en cas d'erreur, pour ne pas bloquer la file ; réessai demain.
    await env.DB.prepare('UPDATE users SET last_sent = ? WHERE id = ?').bind(today, u.id).run();
  }
}

async function sendForUser(env, u, token, today) {
  const top = await topOffers(env, u, token);
  if (!top.length) return;
  await sendMail(env, u.email, `Vos ${top.length} offres du jour – ${u.metier}`, digest(u, top), u.token);
  await markSent(env, u.id, top, today);
  // On ne garde que 60 jours d'historique d'offres envoyées
  await env.DB.prepare("DELETE FROM sent WHERE user_id = ? AND day < date('now', '-60 days')").bind(u.id).run();
}

const markSent = (env, userId, offers, day) => env.DB.prepare('INSERT OR IGNORE INTO sent (user_id, offer_id, day) SELECT ?1, value, ?2 FROM json_each(?3)').bind(userId, day, JSON.stringify(offers.map((o) => o.id))).run();

// Les 10 offres les plus proches du CV (u.vec), hors offres déjà envoyées à u.id
async function topOffers(env, u, token) {
  // Une recherche par profil (métier + zone + contrat) et par jour, partagée entre inscrits via le cache D1.
  const dedupe = (list) => { const k = new Set(); return list.filter((o) => { const x = (o.intitule + '|' + (o.entreprise?.nom || '')).toLowerCase(); if (k.has(x)) return false; k.add(x); return true; }); };
  const az = (who) => (env.ADZUNA_APP_ID ? cached(env, 'az', who, 3, () => searchAdzuna(env, who, 3)) : []);
  const jb = (who) => (env.JOOBLE_KEY ? cached(env, 'jb', who, 3, () => searchJooble(env, who, 3)) : []);
  const ft = (who, days) => (token ? cached(env, 'ft', who, days, () => searchOffers(token, who, days)) : []);
  const lo = (who) => searchLocal(env, who, 30).catch((e) => (console.error('local', e.message), []));
  let [ftList, azList, jbList, loList] = await Promise.all([ft(u, 1), az(u), jb(u), lo(u)]);
  if (token && ftList.length < 10) ftList = await ft(u, 3);
  let offers = dedupe([...ftList, ...azList, ...jbList, ...loList]);
  if (offers.length < 5 && u.metier.split(/\s+/).length > 2) {
    const short = { ...u, metier: u.metier.split(/\s+/).slice(0, 2).join(' ') };
    const more = await Promise.all([ft(short, 3), azList.length ? [] : az(short), jbList.length ? [] : jb(short), loList.length ? [] : lo(short)]);
    offers = dedupe([...offers, ...more.flat()]);
  }
  if (CONTRAT_WORDS[u.contrat]) offers = offers.filter((o) => CONTRAT_WORDS[u.contrat].test(`${o.intitule} ${o.typeContratLibelle || ''} ${o.description || ''}`));
  if (!offers.length) return [];
  const { results: done } = await env.DB.prepare('SELECT offer_id FROM sent WHERE user_id = ?').bind(u.id).all();
  const seen = new Set(done.map((d) => d.offer_id));
  offers = offers.filter((o) => !seen.has(o.id)).slice(0, OFFERS_PER_USER);
  if (!offers.length) return [];
  const vecs = await embed(env, offers.map((o) => `${o.intitule}\n${(o.description || '').slice(0, 1500)}`));
  const cv = typeof u.vec === 'string' ? JSON.parse(u.vec) : u.vec;
  const now = Date.now();
  const scored = offers.map((o, i) => {
    const ageDays = (now - Date.parse(o.dateCreation || o.dateActualisation || now)) / 864e5;
    const recency = Math.max(0, 1 - ageDays / 7) * 0.05;   // léger bonus aux offres les plus récentes
    return { o, s: cosine(cv, vecs[i]) + recency };
  }).sort((a, b) => b.s - a.s).slice(0, 10);
  return scored.map((x) => x.o);
}

// Offres affichées tout de suite sur le site après validation (comptées comme déjà vues : l'e-mail en apporte d'autres)
async function instantOffers(env, userId, u) {
  try {
    const token = env.FT_CLIENT_ID ? await ftToken(env).catch(() => null) : null;
    const top = await topOffers(env, { ...u, id: userId }, token);
    if (top.length) await markSent(env, userId, top, new Date().toISOString().slice(0, 10));
    return top.map((o) => ({
      titre: o.intitule || 'Offre', entreprise: o.entreprise?.nom || '', lieu: o.lieuTravail?.libelle || '',
      contrat: o.typeContratLibelle || o.typeContrat || '', date: o.dateCreation ? new Date(o.dateCreation).toLocaleDateString('fr-FR') : '',
      url: o.url || `https://candidat.francetravail.fr/offres/recherche/detail/${encodeURIComponent(o.id)}`, source: o.source || 'France Travail',
    }));
  } catch (e) {
    console.error('instantOffers', e.message);
    return [];
  }
}

// ---------- État des sources (sans secret ; Adzuna non appelé pour ménager son quota)
async function status(env) {
  const out = { franceTravail: 'non configuré', adzuna: env.ADZUNA_APP_ID ? 'configuré' : 'non configuré', jooble: 'non configuré', email: env.BREVO_KEY ? 'Brevo configuré' : 'Brevo non configuré' };
  if (env.FT_CLIENT_ID) {
    try {
      const n = (await searchOffers(await ftToken(env), { metier: 'comptable', lieu: 'IDF', contrat: '' }, 7)).length;
      out.franceTravail = `OK (${n} offres test)`;
    } catch (e) {
      out.franceTravail = 'erreur : ' + String(e.message || e).slice(0, 120);
      const id = String(env.FT_CLIENT_ID), sec = String(env.FT_CLIENT_SECRET || '');
      // Indices de format uniquement, jamais les valeurs
      out.verif = { idCommenceParPAR: id.trim().startsWith('PAR_'), secretPresent: sec.trim().length > 0, espacesAutour: id !== id.trim() || sec !== sec.trim(), idPlusLongQueSecret: id.trim().length > sec.trim().length };
    }
  }
  if (env.JOOBLE_KEY) {
    try {
      const n = (await searchJooble(env, { metier: 'comptable', lieu: 'IDF', contrat: '' }, 7)).length;
      out.jooble = `OK (${n} offres test)`;
    } catch (e) { out.jooble = 'erreur : ' + String(e.message || e).slice(0, 120); }
  }
  const c = await env.DB.prepare("SELECT COUNT(*) n, SUM(idf) idf FROM jobs").first();
  const st = await env.DB.prepare('SELECT data FROM cache WHERE k = ?').bind('collect').first();
  const cs = st ? JSON.parse(st.data) : null;
  out.sitesCarrieres = `${c.n} offres en base (${c.idf || 0} en Île-de-France), ${BOARDS.length} entreprises suivies` + (cs ? ` ; collecte du ${cs.day} : ${cs.done ? 'terminée' : `en cours (${cs.i}/${BOARDS.length})`}${cs.errors?.length ? ', erreurs : ' + cs.errors.join(' ; ') : ''}` : '');
  return json(out);
}

// ---------- API publique des offres collectées : /api/offres?q=comptable&zone=IDF&contrat=CDI&jours=30
async function apiOffres(url, env) {
  const p = url.searchParams;
  const q = (p.get('q') || '').slice(0, 80);
  if (!q.trim()) return json({ ok: false, error: 'Paramètre q obligatoire (ex. ?q=comptable&zone=IDF)' }, 400);
  const contrat = CONTRATS.includes(p.get('contrat')) ? p.get('contrat') : '';
  const jours = Math.min(30, Math.max(1, parseInt(p.get('jours'), 10) || 30));
  const limit = Math.min(100, Math.max(1, parseInt(p.get('limit'), 10) || 50));
  let list = await searchLocal(env, { metier: q, lieu: p.get('zone') === 'IDF' ? 'IDF' : '', contrat }, jours, limit);
  if (CONTRAT_WORDS[contrat]) list = list.filter((o) => CONTRAT_WORDS[contrat].test(`${o.intitule} ${o.typeContratLibelle} ${o.description}`));
  return new Response(JSON.stringify({ ok: true, total: list.length, offres: list.map((o) => ({ id: o.id, titre: o.intitule, entreprise: o.entreprise.nom, lieu: o.lieuTravail.libelle, contrat: o.typeContratLibelle, publiee: o.dateCreation, url: o.url })) }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=600' },
  });
}

// ---------- France Travail
async function ftToken(env) {
  const r = await fetch('https://entreprise.francetravail.fr/connexion/oauth2/access_token?realm=%2Fpartenaire', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: String(env.FT_CLIENT_ID).trim(), client_secret: String(env.FT_CLIENT_SECRET || '').trim(), scope: 'api_offresdemploiv2 o2dsoffre' }),
  });
  if (!r.ok) throw new Error('France Travail token ' + r.status + ' ' + (await r.text()).slice(0, 120));
  return (await r.json()).access_token;
}

async function searchOffers(token, u, days) {
  const q = new URLSearchParams({ motsCles: u.metier.replace(/[^\p{L}\p{N} '-]/gu, ' ').trim().split(/\s+/).slice(0, 4).join(','), publieeDepuis: String(days), range: '0-149', sort: '1' });
  if (u.lieu === 'IDF') q.set('region', '11');   // code INSEE de l'Île-de-France
  else if (u.dept) q.set('departement', u.dept);
  if (u.contrat === 'ALT') q.set('natureContrat', 'E2,FS');
  else if (u.contrat === 'STAGE') q.set('motsCles', q.get('motsCles') + ',stage');
  else if (u.contrat) q.set('typeContrat', u.contrat);
  const r = await fetch('https://api.francetravail.io/partenaire/offresdemploi/v2/offres/search?' + q, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
  if (r.status === 204) return [];
  if (!r.ok) throw new Error('France Travail search ' + r.status);
  return (await r.json()).resultats || [];
}

// ---------- Cache des recherches (1 jour) et pause d'une source bloquée
async function cached(env, src, u, days, fn) {
  const day = new Date().toISOString().slice(0, 10);
  const key = [src, u.metier.toLowerCase().trim(), u.lieu || '', u.dept || '', u.contrat || '', days].join('|');
  const hit = await env.DB.prepare('SELECT data FROM cache WHERE k = ? AND day = ?').bind(key, day).first();
  if (hit) return JSON.parse(hit.data);
  const blocked = await env.DB.prepare('SELECT 1 FROM cache WHERE k = ? AND day = ?').bind('blocked|' + src, day).first();
  if (blocked) return [];
  let list;
  try {
    list = await fn();
  } catch (e) {
    if (/ 429/.test(e.message)) {   // quota dépassé : on n'insiste pas avant demain
      await env.DB.prepare('INSERT OR REPLACE INTO cache (k, day, data) VALUES (?,?,?)').bind('blocked|' + src, day, '[]').run();
      console.error(src, 'quota dépassé, pause jusqu\'à demain');
      return [];
    }
    console.error(src, e.message);   // une source en panne ne bloque pas les autres
    return [];
  }
  list = list.map((o) => ({ ...o, description: (o.description || '').slice(0, 1500) }));
  await env.DB.prepare('INSERT OR REPLACE INTO cache (k, day, data) VALUES (?,?,?)').bind(key, day, JSON.stringify(list)).run();
  return list;
}

// ---------- Adzuna (offres normalisées au format France Travail)
async function searchAdzuna(env, u, days) {
  const q = new URLSearchParams({ app_id: env.ADZUNA_APP_ID, app_key: env.ADZUNA_APP_KEY, what: u.metier, results_per_page: '50', max_days_old: String(days), sort_by: 'date', 'content-type': 'application/json' });
  if (u.lieu === 'IDF') q.set('where', 'Ile-de-France');
  else if (u.dept) q.set('where', DEPTS[u.dept] || u.dept);
  if (u.contrat === 'CDI') q.set('permanent', '1');
  if (u.contrat === 'CDD' || u.contrat === 'MIS') q.set('contract', '1');
  if (u.contrat === 'STAGE') q.set('what_or', 'stage stagiaire');
  if (u.contrat === 'ALT') q.set('what_or', 'alternance apprentissage apprenti alternant');
  const r = await fetch('https://api.adzuna.com/v1/api/jobs/fr/search/1?' + q);
  if (!r.ok) throw new Error('Adzuna ' + r.status);
  return ((await r.json()).results || []).map((a) => ({
    id: 'AZ' + a.id,
    url: a.redirect_url,
    intitule: (a.title || '').replace(/<[^>]+>/g, ''),
    description: (a.description || '').replace(/<[^>]+>/g, ''),
    dateCreation: a.created,
    entreprise: { nom: a.company?.display_name },
    lieuTravail: { libelle: a.location?.display_name },
    typeContratLibelle: a.contract_type === 'permanent' ? 'CDI' : a.contract_type === 'contract' ? 'CDD / mission' : '',
    source: 'Adzuna',
  }));
}

// ---------- Jooble (offres normalisées au même format)
const JOOBLE_TYPES = { CDI: /\bCDI\b/i, CDD: /\bCDD\b/i, MIS: /int[ée]rim/i };
async function searchJooble(env, u, days) {
  const kw = u.contrat === 'STAGE' ? u.metier + ' stage' : u.contrat === 'ALT' ? u.metier + ' alternance' : u.metier;
  const body = { keywords: kw, location: u.lieu === 'IDF' ? 'Île-de-France' : u.dept ? DEPTS[u.dept] || u.dept : '', page: '1', ResultOnPage: '50', datecreatedfrom: new Date(Date.now() - days * 864e5).toISOString().slice(0, 10) };
  // Clé « France » obligatoire : une clé d'un autre pays renvoie 403 ici (et des offres étrangères ailleurs)
  const r = await fetch('https://fr.jooble.org/api/' + encodeURIComponent(String(env.JOOBLE_KEY).trim()), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('Jooble ' + r.status + (r.status === 403 ? ' (clé non valable pour la France)' : ''));
  const strip = (x) => String(x || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  let jobs = ((await r.json()).jobs || []).map((j) => ({
    id: 'JB' + j.id,
    url: j.link,
    intitule: strip(j.title),
    description: strip(j.snippet),
    dateCreation: j.updated,
    entreprise: { nom: strip(j.company) },
    lieuTravail: { libelle: strip(j.location) },
    typeContratLibelle: strip(j.type),
    source: 'Jooble',
  }));
  // Contrat : on écarte seulement les offres dont le type indiqué contredit le choix
  const want = JOOBLE_TYPES[u.contrat];
  if (want) jobs = jobs.filter((o) => !o.typeContratLibelle || want.test(o.typeContratLibelle) || !Object.values(JOOBLE_TYPES).some((re) => re.test(o.typeContratLibelle)));
  return jobs;
}

// ---------- IA : métier recherché lu dans le CV
let lastAiError = '';
async function guessMetier(env, cv, model = LLM_MODELS[0]) {
  try {
    const res = await env.AI.run(model, {
      messages: [
        { role: 'system', content: "Tu lis un CV et tu réponds uniquement par l'intitulé du poste que la personne recherche ou occupe, en français, en 2 à 5 mots, tel qu'on le taperait dans un moteur de recherche d'offres d'emploi (exemples : Développeur web, Assistante de direction, Cariste, Serveur, Comptable). Pas de phrase, pas de ponctuation, pas de guillemets." },
        { role: 'user', content: cv.slice(0, 4000) },
      ],
      max_tokens: 20,
      temperature: 0,
    });
    const t = String(res.response || '').split('\n')[0].replace(/["«».:*]/g, '').replace(/^(intitulé|poste|métier)\s*:?\s*/i, '').trim();
    return t.length >= 2 && t.length <= 60 && t.split(/\s+/).length <= 7 ? t : '';
  } catch (e) {
    console.error('guessMetier', model, e.message);
    lastAiError = e.message;
    return '';
  }
}

// ---------- IA (embeddings)
async function embed(env, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const res = await env.AI.run(EMB_MODEL, { text: texts.slice(i, i + 50) });
    const data = res.data || res.response;
    if (!Array.isArray(data)) throw new Error('Réponse IA inattendue');
    out.push(...data);
  }
  return out;
}
function cosine(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return d / (Math.sqrt(na * nb) || 1);
}

// ---------- E-mails (Brevo)
// Brevo d'abord ; si Brevo refuse (quota, panne…), MailerSend prend le relais.
async function sendMail(env, to, subject, html, token) {
  const unsub = `${SITE}/unsub?t=${token}`;
  const msKey = env.MAILERSEND_KEY || env.MAILSENDER_KEY || env.MAILERSEND_API_KEY || env.MAILERSEND_TOKEN;
  if (!env.SENDER_EMAIL) throw new Error('Secret SENDER_EMAIL manquant dans Cloudflare.');
  const providers = [];
  if (env.BREVO_KEY) providers.push(['Brevo', () => fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ sender: { name: BRAND, email: env.SENDER_EMAIL }, to: [{ email: to }], subject, htmlContent: html, headers: { 'List-Unsubscribe': `<${unsub}>` } }),
  })]);
  if (msKey) providers.push(['MailerSend', () => fetch('https://api.mailersend.com/v1/email', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + msKey, 'Content-Type': 'application/json' },
    // en-têtes personnalisés interdits sur l'offre gratuite MailerSend ; le lien de désinscription est dans le corps
    body: JSON.stringify({ from: { email: env.SENDER_EMAIL, name: BRAND }, to: [{ email: to }], subject, html }),
  })]);
  if (!providers.length) throw new Error("Aucune clé d'envoi trouvée : ajoutez le secret BREVO_KEY (ou MAILERSEND_KEY) dans Cloudflare.");
  const errors = [];
  for (const [name, send] of providers) {
    try {
      const r = await send();
      if (r.ok) return name;
      errors.push(`${name} ${r.status} ${(await r.text()).slice(0, 150)}`);
    } catch (e) {
      errors.push(`${name} ${e.message}`);
    }
  }
  throw new Error('E-mail : ' + errors.join(' | '));
}

function digest(u, offers) {
  const items = offers.map((o) => {
    const link = o.url || `https://candidat.francetravail.fr/offres/recherche/detail/${encodeURIComponent(o.id)}`;
    const meta = [o.entreprise?.nom, o.lieuTravail?.libelle, o.typeContratLibelle || o.typeContrat, o.dateCreation ? new Date(o.dateCreation).toLocaleDateString('fr-FR') : ''].filter(Boolean).map(esc).join(' · ');
    return `<tr><td style="padding:14px 0;border-bottom:1px solid #e5e7eb">
      <a href="${link}" style="font-size:16px;font-weight:600;color:#1d4ed8;text-decoration:none">${esc(o.intitule || 'Offre')}</a>
      <div style="color:#6b7280;font-size:13px;margin-top:4px">${meta}</div></td></tr>`;
  }).join('');
  return mailLayout(`<p>Bonjour,</p><p>Voici les offres publiées récemment qui ressemblent le plus à votre CV (<strong>${esc(u.metier)}</strong>${u.lieu === 'IDF' ? ', Île-de-France' : ', toute la France'}${u.contrat ? ', ' + CONTRAT_LABEL[u.contrat] : ''}) :</p>
    <table width="100%" cellspacing="0" cellpadding="0">${items}</table>
    <p style="color:#6b7280;font-size:13px">Offres issues ${[...new Set(offers.map((o) => o.source || 'France Travail'))].map((x) => (/^[AEIOU]/i.test(x) ? "d'" : 'de ') + x).join(' et ')}. Le classement est automatique : vérifiez toujours le détail de l'offre avant de postuler.</p>`, u.token);
}

function mailLayout(body, token) {
  return `<!DOCTYPE html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,sans-serif;color:#111827">
  <div style="max-width:600px;margin:0 auto;background:#fff;padding:24px">
  <div style="font-weight:700;font-size:18px;margin-bottom:12px">${BRAND}</div>${body}
  <p style="color:#9ca3af;font-size:12px;margin-top:28px">Vous recevez cet e-mail car vous vous êtes inscrit sur ${SITE.replace('https://', '')}.
  <a href="${SITE}/unsub?t=${token}" style="color:#6b7280">Se désinscrire et supprimer mes données</a></p></div></body></html>`;
}

// ---------- Utilitaires
async function step(name, fn) {
  try { return await fn(); } catch (e) { e.step = name; throw e; }
}
const DEPTS = {'01':'Ain','02':'Aisne','03':'Allier','04':'Alpes-de-Haute-Provence','05':'Hautes-Alpes','06':'Alpes-Maritimes','07':'Ardèche','08':'Ardennes','09':'Ariège','10':'Aube','11':'Aude','12':'Aveyron','13':'Bouches-du-Rhône','14':'Calvados','15':'Cantal','16':'Charente','17':'Charente-Maritime','18':'Cher','19':'Corrèze','2A':'Corse-du-Sud','2B':'Haute-Corse','21':"Côte-d'Or",'22':"Côtes-d'Armor",'23':'Creuse','24':'Dordogne','25':'Doubs','26':'Drôme','27':'Eure','28':'Eure-et-Loir','29':'Finistère','30':'Gard','31':'Haute-Garonne','32':'Gers','33':'Gironde','34':'Hérault','35':'Ille-et-Vilaine','36':'Indre','37':'Indre-et-Loire','38':'Isère','39':'Jura','40':'Landes','41':'Loir-et-Cher','42':'Loire','43':'Haute-Loire','44':'Loire-Atlantique','45':'Loiret','46':'Lot','47':'Lot-et-Garonne','48':'Lozère','49':'Maine-et-Loire','50':'Manche','51':'Marne','52':'Haute-Marne','53':'Mayenne','54':'Meurthe-et-Moselle','55':'Meuse','56':'Morbihan','57':'Moselle','58':'Nièvre','59':'Nord','60':'Oise','61':'Orne','62':'Pas-de-Calais','63':'Puy-de-Dôme','64':'Pyrénées-Atlantiques','65':'Hautes-Pyrénées','66':'Pyrénées-Orientales','67':'Bas-Rhin','68':'Haut-Rhin','69':'Rhône','70':'Haute-Saône','71':'Saône-et-Loire','72':'Sarthe','73':'Savoie','74':'Haute-Savoie','75':'Paris','76':'Seine-Maritime','77':'Seine-et-Marne','78':'Yvelines','79':'Deux-Sèvres','80':'Somme','81':'Tarn','82':'Tarn-et-Garonne','83':'Var','84':'Vaucluse','85':'Vendée','86':'Vienne','87':'Haute-Vienne','88':'Vosges','89':'Yonne','90':'Territoire de Belfort','91':'Essonne','92':'Hauts-de-Seine','93':'Seine-Saint-Denis','94':'Val-de-Marne','95':"Val-d'Oise",'971':'Guadeloupe','972':'Martinique','973':'Guyane','974':'La Réunion','976':'Mayotte'};
function toDept(s) {
  s = s.trim().toUpperCase().replace(/\s/g, '');
  if (!s) return '';
  if (/^(2A|2B)$/.test(s)) return s;
  if (/^\d{5}$/.test(s)) {
    if (s.startsWith('97')) return s.slice(0, 3);
    if (s.startsWith('20')) return Number(s) < 20200 ? '2A' : '2B';
    return s.slice(0, 2);
  }
  if (/^97[1-6]$/.test(s)) return s;
  if (/^\d{1,2}$/.test(s) && Number(s) >= 1 && Number(s) <= 95 && Number(s) !== 20) return s.padStart(2, '0');
  return null;
}
const clean = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rand = () => [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
function page(title, body) {
  return new Response(`<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} – ${BRAND}</title><link rel="stylesheet" href="/style.css"></head>
  <body><header class="top"><a href="/" class="logo">${BRAND}</a></header><main class="box"><h1>${title}</h1>${body}<p><a href="/">Retour à l'accueil</a></p></main></body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

export { toDept, cosine, searchAdzuna, searchJooble, guessMetier };
