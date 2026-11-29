/**
 * 2D.5: ¿el nombre de un plato sugiere huevo crudo o poco cocinado? (tortilla, mayonesa, alioli, tiramisú,
 * carbonara…). Solo es una SUGERENCIA: nunca marca nada por su cuenta; la persona decide.
 * Sin acentos y sin distinguir mayúsculas; por palabra o inicio de palabra para no saltar con «huevera».
 */
const EGG_WORDS = [
  'tortilla',
  'mayonesa',
  'mahonesa',
  'alioli',
  'allioli',
  'ali oli',
  'tiramisu',
  'carbonara',
  'mousse',
  'merengue',
  'huevo',
  'huevos',
  'revuelto',
  'salsa holandesa',
  'holandesa',
  'bernesa',
  'sabayon',
  'zabaglione',
  'steak tartar',
];

const strip = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function suggestsRawEgg(name: string): boolean {
  const n = ` ${strip(name).replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  return EGG_WORDS.some((w) => n.includes(` ${w}`) || n.includes(` ${w}s `));
}
