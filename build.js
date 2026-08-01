#!/usr/bin/env node
/*
 * Inlines src/* into the single self-contained gc-extract.html.
 * Run `node build.js` after editing anything under src/.
 */
const fs = require('fs');
const path = require('path');

const src = (name) => fs.readFileSync(path.join(__dirname, 'src', name), 'utf8');

const capture = src('capture.js');
const diagnose = src('diagnose.js');

for (const [name, code] of [['capture.js', capture], ['diagnose.js', diagnose]]) {
  if (code.includes('</script')) {
    throw new Error(`${name} contains a </script sequence and cannot be inlined verbatim`);
  }
}

// split/join rather than String.replace: several sources contain `$&` and `$'`
// inside regular expressions, which replace() would treat as substitutions.
const inject = (html, token, code) => {
  if (!html.includes(token)) throw new Error(`missing placeholder ${token}`);
  return html.split(token).join(code);
};

let html = src('index.html');
html = inject(html, '/*__CSS__*/', src('app.css'));
html = inject(html, '/*__CAPTURE_TEXT__*/', capture);
html = inject(html, '/*__DIAGNOSE_TEXT__*/', diagnose);
html = inject(html, '/*__CAPTURE__*/', capture);
html = inject(html, '/*__NORMALIZE__*/', src('normalize.js'));
html = inject(html, '/*__EXPORT__*/', src('export.js'));
html = inject(html, '/*__APP__*/', src('app.js'));

const out = path.join(__dirname, 'gc-extract.html');
fs.writeFileSync(out, html);

// The bookmarklet form, for anyone who would rather click than paste.
const bookmarklet = 'javascript:' + encodeURIComponent(
  '(function(){var s=document.createElement("script");s.textContent=' +
  JSON.stringify(capture + '\n__gcExtract.run();') +
  ';document.documentElement.appendChild(s);})();'
);
fs.writeFileSync(path.join(__dirname, 'gc-capture.bookmarklet.txt'), bookmarklet + '\n');

// Standalone copy of the diagnostic, for pasting without opening the page.
fs.writeFileSync(path.join(__dirname, 'gc-diagnose.js'), diagnose);

console.log(`wrote gc-extract.html (${(html.length / 1024).toFixed(1)} KB)`);
console.log(`wrote gc-capture.bookmarklet.txt (${(bookmarklet.length / 1024).toFixed(1)} KB)`);
console.log(`wrote gc-diagnose.js (${(diagnose.length / 1024).toFixed(1)} KB)`);
