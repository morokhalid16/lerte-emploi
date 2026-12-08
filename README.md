# Alerte Emploi (emploi.pdfgratuit.com)

Inscription avec CV (lu dans le navigateur), e-mail confirmé, puis chaque matin les 10 offres France Travail les plus proches du CV.
Cloudflare Worker + D1 (base) + Workers AI (embeddings bge-m3) + Brevo (e-mails). Aucune dépendance npm.

## Mise en ligne (une fois)
1. Cloudflare → Storage & Databases → D1 → Create → nom `alerte-emploi`. Copier l'ID dans `wrangler.jsonc` (database_id).
2. Workers & Pages → Create → Import a repository → ce dépôt → Deploy.
3. Worker → Settings → Variables and Secrets → ajouter (type Secret) : ADZUNA_APP_ID, ADZUNA_APP_KEY (et/ou FT_CLIENT_ID, FT_CLIENT_SECRET), MAILERSEND_KEY (ou BREVO_KEY), SENDER_EMAIL.
4. Worker → Settings → Domains & Routes → Add → Custom domain → `emploi.pdfgratuit.com`.
5. MailerSend (ou Brevo) → Domains → ajouter et vérifier `pdfgratuit.com` (enregistrements DNS à créer dans Cloudflare), expéditeur ex. `offres@pdfgratuit.com`.

Test local : les clés vont dans `.dev.vars` (jamais dans git).

Les tables de la base sont créées automatiquement au premier appel.

## Limites du plan gratuit
- 8 inscrits par passage, un passage toutes les 10 minutes de 6 h à 9 h (Paris, hiver) : environ 140 inscrits par jour.
  Au-delà : Workers Paid (5 $/mois) et augmenter USERS_PER_RUN dans src/index.js.
- Brevo gratuit : 300 e-mails par jour.

## Offres des sites carrières (API maison)

`src/collect.js` lit chaque nuit (cron `*/15 1-3 * * *`) les flux publics des outils de recrutement
d'une cinquantaine d'entreprises (liste `BOARDS`) et les stocke dans la table D1 `jobs`.
Pour ajouter une entreprise : ajouter `['sr'|'gh'|'lv'|'rc', 'identifiant']` à `BOARDS`.

- `GET /api/offres?q=vendeur&zone=IDF&contrat=CDI&jours=30` : recherche JSON dans ces offres.
- `GET /api/collect` : avance la collecte du jour (sans effet une fois terminée).
- `GET /api/status` : état des sources.
