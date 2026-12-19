const fs = require('fs');
const path = require('path');

const PDF = /\.pdf$/i;
const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

function pdfIn(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return []; }
  return entries
    .filter((e) => e.isFile() && PDF.test(e.name))
    .map((e) => {
      const p = path.join(dir, e.name);
      let size = 0;
      try { size = fs.statSync(p).size; } catch (err) { /* ignorar */ }
      return { name: e.name, path: p, size };
    })
    .sort((a, b) => collator.compare(a.name, b.name));
}

// Cada subcarpeta = una saga o colección. Si la raíz tiene PDF sueltos, la raíz misma cuenta como una colección.
function scanRoot(root) {
  const groups = [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return groups; }
  const loose = pdfIn(root);
  if (loose.length) groups.push({ name: path.basename(root) || root, files: loose });
  entries
    .filter((e) => e.isDirectory())
    .sort((a, b) => collator.compare(a.name, b.name))
    .forEach((d) => {
      const files = pdfIn(path.join(root, d.name));
      if (files.length) groups.push({ name: d.name, files });
    });
  return groups;
}

module.exports = { scanRoot };
