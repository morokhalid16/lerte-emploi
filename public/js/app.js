(function () {
  var cvText = '';
  var drop = document.getElementById('drop'), file = document.getElementById('cv'), txt = document.getElementById('drop-txt');
  var msg = document.getElementById('msg'), go = document.getElementById('go');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';

  function show(t, ok) { msg.textContent = t; msg.className = 'msg ' + (ok ? 'ok' : 'err'); }
  drop.addEventListener('click', function () { file.click(); });
  drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); file.click(); } });
  drop.addEventListener('dragover', function (e) { e.preventDefault(); });
  drop.addEventListener('drop', function (e) { e.preventDefault(); if (e.dataTransfer.files[0]) read(e.dataTransfer.files[0]); });
  file.addEventListener('change', function () { if (file.files[0]) read(file.files[0]); });

  async function read(f) {
    cvText = ''; drop.classList.remove('ok'); msg.className = 'msg hidden';
    if (!/pdf$/i.test(f.type) && !/\.pdf$/i.test(f.name)) return show('Choisissez un fichier PDF.');
    if (f.size > 10 * 1024 * 1024) return show('Ce fichier est trop lourd (10 Mo maximum).');
    txt.textContent = 'Lecture du CV…';
    try {
      var pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await f.arrayBuffer()) }).promise;
      var parts = [];
      for (var i = 1; i <= Math.min(pdf.numPages, 5); i++) {
        var c = await (await pdf.getPage(i)).getTextContent();
        parts.push(c.items.map(function (it) { return it.str; }).join(' '));
      }
      cvText = parts.join('\n').replace(/\s+/g, ' ').trim();
      if (cvText.length < 200) { txt.textContent = '📄 ' + f.name; return show("Ce PDF contient trop peu de texte lisible (c'est peut-être une photo ou un scan). Exportez votre CV en PDF depuis Word, Google Docs ou Canva."); }
      drop.classList.add('ok'); txt.textContent = '✅ ' + f.name + ' – CV lu';
    } catch (e) { txt.textContent = '📄 Cliquez ou déposez votre CV ici'; show('Impossible de lire ce PDF. Essayez un autre fichier.'); }
  }

  var check = document.getElementById('check'), metierIn = document.getElementById('metier'), okBtn = document.getElementById('ok');
  var form = document.getElementById('f');
  function lock(on) { form.querySelectorAll('input,select,button').forEach(function (x) { if (!check.contains(x)) x.disabled = on; }); }
  function valid() {
    var email = document.getElementById('email').value.trim();
    if (!cvText) { show('Ajoutez votre CV en PDF.'); return null; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { show('Vérifiez votre adresse e-mail.'); return null; }
    if (!document.getElementById('consent').checked) { show('Cochez la case pour accepter la politique de confidentialité.'); return null; }
    return email;
  }

  // Étape 1 : l'IA lit le poste dans le CV, la personne le valide ou le corrige
  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    if (!valid()) return;
    msg.className = 'msg hidden';
    go.disabled = true; go.textContent = 'Lecture du poste dans votre CV…';
    try {
      var r = await fetch('/api/metier', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cv: cvText }) });
      var d = await r.json();
      if (!d.ok) { show((d.error || 'Erreur') + (d.detail ? '\nDétail : ' + d.detail : '')); go.disabled = false; go.textContent = 'Recevoir mes offres chaque matin'; return; }
      metierIn.value = d.metier || '';
      document.getElementById('check-q').textContent = d.metier ? 'Est-ce bien le poste que vous recherchez ?' : 'Quel poste recherchez-vous ?';
      okBtn.textContent = d.metier ? "Oui, c'est ça : valider" : 'Valider';
      lock(true); go.classList.add('hidden'); check.classList.remove('hidden');
      metierIn.focus(); if (d.metier) metierIn.select();
    } catch (err) { show('Connexion impossible. Réessayez dans un instant.'); go.disabled = false; go.textContent = 'Recevoir mes offres chaque matin'; }
  });
  metierIn.addEventListener('input', function () { okBtn.textContent = 'Valider ce poste'; });
  metierIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); okBtn.click(); } });

  // Les offres du jour, affichées tout de suite
  function el(tag, cls, text) { var x = document.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x; }
  function render(list, metier) {
    var box = document.getElementById('offres');
    box.innerHTML = '';
    if (!list.length) {
      box.appendChild(el('p', 'empty', "Pas d'offre récente pour « " + metier + ' » pour le moment. Dès que de nouvelles offres sont publiées, vous les recevez par e-mail.'));
    } else {
      box.appendChild(el('h2', '', 'Vos ' + list.length + ' offres du moment'));
      box.appendChild(el('p', 'sub', 'Classées selon leur proximité avec votre CV. Les suivantes arrivent par e-mail chaque matin, jamais deux fois les mêmes.'));
      list.forEach(function (o) {
        var card = el('article', 'offre');
        var a = el('a', '', o.titre); a.href = o.url; a.target = '_blank'; a.rel = 'noopener nofollow';
        card.appendChild(a);
        card.appendChild(el('div', 'meta', [o.entreprise, o.lieu, o.contrat, o.date].filter(Boolean).join(' · ')));
        box.appendChild(card);
      });
    }
    box.classList.remove('hidden');
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // Étape 2 : inscription avec le poste validé
  okBtn.addEventListener('click', async function () {
    var metier = metierIn.value.trim();
    if (metier.length < 2) { show('Indiquez le poste recherché (ex. Comptable, Vendeur).'); metierIn.focus(); return; }
    okBtn.disabled = true; metierIn.disabled = true; okBtn.textContent = 'Recherche de vos offres…';
    try {
      var r = await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: valid(), zone: document.getElementById('zone').value, contrat: document.getElementById('contrat').value, cv: cvText, metier: metier, consent: true }) });
      var d = await r.json();
      show((d.message || d.error || 'Erreur') + (d.detail ? '\nDétail : ' + d.detail : ''), d.ok);
      if (d.ok) { check.classList.add('hidden'); render(d.offres || [], metier); return; }
    } catch (err) { show('Connexion impossible. Réessayez dans un instant.'); }
    okBtn.disabled = false; metierIn.disabled = false; okBtn.textContent = 'Valider';
  });
})();
