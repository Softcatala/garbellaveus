// Anonymous player aliases: a native animal of the Catalan-speaking lands plus
// an adjective that agrees with it in gender ("Teixó Tossut", "Guineu Eixerida").
//
// Every word was checked against the IEC dictionary (DIEC2, dlc.iec.cat) on
// 2026-12-10 for spelling, grammatical gender and feminine form. Left out on
// purpose: words whose main or other sense reads badly as a nickname (esquirol =
// strikebreaker, os = bone, duc = duke, murri, sorneguer, astut), forms DIEC
// only lists as variants (cargol → caragol, àliga → àguila, verderol → verdum)
// and species that are introduced rather than native (geneta, daina).

export interface Animal {
  name: string;
  gender: 'm' | 'f';
}

export const ANIMALS: readonly Animal[] = [
  // Masculine
  ...[
    'teixó', 'isard', 'llop', 'senglar', 'cabirol', 'eriçó', 'voltor', 'trencalòs',
    'gripau', 'tritó', 'dragó', 'falcó', 'pit-roig', 'rossinyol', 'mussol', 'gaig',
    'tudó', 'cabussó', 'conill', 'talp', 'ratpenat', 'dofí', 'tord', 'escurçó',
    'abellerol', 'blauet', 'corb', 'astor', 'milà', 'xoriguer', 'picot', 'pinsà',
    'cucut', 'mart', 'cérvol', 'gavià', 'gamarús', 'esparver', 'capsigrany', 'mosquiter',
    'rascló',
  ].map((name) => ({ name, gender: 'm' as const })),
  // Feminine (puput is "m. o f." in DIEC; used here as feminine, as most speakers do)
  ...[
    'guineu', 'mostela', 'llúdria', 'àguila', 'oreneta', 'cigonya', 'merla', 'garsa',
    'mallerenga', 'cuereta', 'puput', 'òliba', 'gavina', 'sargantana', 'granota',
    'salamandra', 'tortuga', 'cadernera', 'alosa', 'perdiu', 'guatlla', 'fagina',
    'musaranya', 'llebre', 'abella', 'papallona', 'gralla', 'xixella', 'griva',
  ].map((name) => ({ name, gender: 'f' as const })),
];

// [masculine, feminine]
export const ADJECTIVES: readonly (readonly [string, string])[] = [
  ['tossut', 'tossuda'], ['espavilat', 'espavilada'], ['eixerit', 'eixerida'],
  ['trempat', 'trempada'], ['matiner', 'matinera'], ['tranquil', 'tranquil·la'],
  ['valent', 'valenta'], ['curiós', 'curiosa'], ['atent', 'atenta'], ['savi', 'sàvia'],
  ['despert', 'desperta'], ['entremaliat', 'entremaliada'], ['pacient', 'pacient'],
  ['alegre', 'alegre'], ['rialler', 'riallera'], ['juganer', 'juganera'],
  ['viatger', 'viatgera'], ['feiner', 'feinera'], ['fidel', 'fidel'],
  ['discret', 'discreta'], ['bufó', 'bufona'], ['llest', 'llesta'], ['ferm', 'ferma'],
  ['agosarat', 'agosarada'], ['enginyós', 'enginyosa'], ['nocturn', 'nocturna'],
  ['xiroi', 'xiroia'], ['decidit', 'decidida'], ['constant', 'constant'],
  ['observador', 'observadora'], ['silenciós', 'silenciosa'], ['àgil', 'àgil'],
  ['valerós', 'valerosa'], ['tenaç', 'tenaç'], ['puntual', 'puntual'],
  ['rumbós', 'rumbosa'], ['incansable', 'incansable'], ['llaminer', 'llaminera'],
];

const capitalise = (word: string) => word.charAt(0).toLocaleUpperCase('ca') + word.slice(1);

export function aliasFor(animal: Animal, adjective: readonly [string, string]): string {
  return `${capitalise(animal.name)} ${capitalise(adjective[animal.gender === 'm' ? 0 : 1])}`;
}

// Picks an alias nobody holds yet. Tries random combinations first; once the
// lists run thin it appends a number ("Llop Valent 2").
export function pickAlias(taken: ReadonlySet<string>, random: () => number = Math.random): string {
  const pick = () =>
    aliasFor(ANIMALS[Math.floor(random() * ANIMALS.length)], ADJECTIVES[Math.floor(random() * ADJECTIVES.length)]);
  for (let i = 0; i < 50; i++) {
    const alias = pick();
    if (!taken.has(alias)) return alias;
  }
  const base = pick();
  for (let n = 2; ; n++) {
    const alias = `${base} ${n}`;
    if (!taken.has(alias)) return alias;
  }
}
