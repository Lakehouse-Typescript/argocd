/** A page that shows the description of the REST API without any other files. */

/** The script of the page. It only sets texts, never HTML. */
const script = `
const element = (name, text, ...children) => {
  const node = document.createElement(name);
  if (text) node.textContent = text;
  node.append(...children);
  return node;
};
const typeName = (schema = {}) => {
  if (schema.$ref) return schema.$ref.split('/').pop();
  if (schema.type === 'array') return typeName(schema.items) + '[]';
  return schema.type || schema.title || 'object';
};
const linkTo = (schema) => {
  const name = typeName(schema);
  const link = element('a', name);
  link.href = '#' + name.replace(/(\\[\\])+$/, '');
  return link;
};
const table = (titles, rows) => {
  const cells = (name, values) => element('tr', '', ...values.map((value) =>
    element(name, typeof value === 'string' ? value : '', ...(typeof value === 'string' ? [] : [value]))));
  return element('table', '', cells('th', titles), ...rows.map((row) => cells('td', row)));
};
const showOperation = (path, method, operation) => {
  const title = element('summary', '', element('b', method.toUpperCase()), ' ' + path);
  const details = element('details', '', title, element('p', operation.summary || operation.description));
  const parameters = operation.parameters || [];
  if (parameters.length > 0) details.append(table(['Parameter', 'In', 'Type', 'Description'], parameters.map(
    (parameter) => [parameter.name + (parameter.required ? ' *' : ''), parameter.in,
      parameter.schema ? linkTo(parameter.schema) : typeName(parameter), parameter.description || ''])));
  const answers = Object.entries(operation.responses || {});
  details.append(table(['Status', 'Type', 'Description'], answers.map(
    ([status, answer]) => [status, answer.schema ? linkTo(answer.schema) : '', answer.description || ''])));
  return details;
};
const showDefinition = ([name, schema]) => {
  const details = element('details', '', element('summary', name), element('p', schema.description || schema.title));
  details.id = name;
  const fields = Object.entries(schema.properties || {});
  if (fields.length > 0) details.append(table(['Field', 'Type', 'Description'],
    fields.map(([field, type]) => [field, linkTo(type), type.description || type.title || ''])));
  return details;
};
const openTarget = () => {
  const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
  if (!target) return;
  target.open = true;
  target.scrollIntoView();
};
fetch('swagger.json').then((response) => {
  if (!response.ok) throw new Error(response.status + ' ' + response.statusText);
  return response.json();
}).then((api) => {
  const groups = new Map();
  for (const [path, methods] of Object.entries(api.paths))
    for (const [method, operation] of Object.entries(methods)) {
      const tag = (operation.tags || ['Others'])[0];
      groups.set(tag, [...(groups.get(tag) || []), showOperation(path, method, operation)]);
    }
  const sections = [...groups].map(([tag, operations]) => element('section', '', element('h2', tag), ...operations));
  document.querySelector('main').replaceChildren(...sections,
    element('section', '', element('h2', 'Types'), ...Object.entries(api.definitions || {}).map(showDefinition)));
  addEventListener('hashchange', openTarget);
  openTarget();
}).catch((error) => {
  document.querySelector('main').textContent = 'Cannot load the description: ' + error.message;
});
`;

/** The page. It must be next to `swagger.json`. */
export const swaggerPage = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width">
    <title>Argo CD API</title>
    <style>
      :root { color-scheme: light dark; font: 15px/1.5 system-ui, sans-serif; }
      body { max-width: 70rem; margin: 0 auto; padding: 1rem; }
      summary { cursor: pointer; font-family: ui-monospace, monospace; padding: .3rem 0; overflow-wrap: anywhere; }
      table { border-collapse: collapse; width: 100%; margin: .5rem 0 1rem; }
      th, td { border-bottom: 1px solid #8884; padding: .3rem .6rem; text-align: left; vertical-align: top; }
      td { overflow-wrap: anywhere; }
    </style>
  </head>
  <body>
    <h1>Argo CD API</h1>
    <p><a href="swagger.json">OpenAPI description</a></p>
    <main>Loading…</main>
    <script>${script}</script>
  </body>
</html>
`;
