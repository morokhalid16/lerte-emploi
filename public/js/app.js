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

  document.getElementById('f').addEventListener('submit', async function (e) {
    e.preventDefault();
    var email = document.getElementById('email').value.trim(), metier = document.getElementById('metier').value.trim();
    if (!cvText) return show('Ajoutez votre CV en PDF.');
    if (!document.getElementById('metier-box').classList.contains('hidden') && metier.length < 2) return show('Indiquez le métier recherché.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return show('Vérifiez votre adresse e-mail.');
    if (!document.getElementById('consent').checked) return show('Cochez la case pour accepter la politique de confidentialité.');
    go.disabled = true; go.textContent = 'Analyse du CV…';
    try {
      var r = await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email, metier: metier, lieu: document.getElementById('lieu').value.trim(), contrat: document.getElementById('contrat').value, cv: cvText, consent: true }) });
      var d = await r.json();
      show(d.message || d.error || 'Erreur', d.ok);
      if (d.needMetier) { document.getElementById('metier-box').classList.remove('hidden'); document.getElementById('metier').focus(); }
      if (d.ok) document.getElementById('f').querySelectorAll('input,select,button').forEach(function (x) { x.disabled = true; });
    } catch (err) { show('Connexion impossible. Réessayez dans un instant.'); }
    go.textContent = 'Recevoir mes offres chaque matin'; if (!msg.classList.contains('ok')) go.disabled = false;
  });
})();
