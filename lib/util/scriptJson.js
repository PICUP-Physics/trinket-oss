// JSON for inline <script> blocks: escapes the characters a browser would otherwise treat as markup.
function scriptJson(value) {
  var json = JSON.stringify(value);
  if (json === undefined) json = 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

module.exports = scriptJson;
