/**
 * Fictional sample data for the mockup — three seasons, each its own little database.
 *
 * Contains Andre's example verbatim as reachable paths:
 *   Demofest 2026 › Projekt X › Künstler A › Projekt Z
 *   Demofest 2026 › Projekt X › Künstler B › Projekt Y
 * next to today's usual shape (Festival › Künstler › Projekte), an artist with no project yet and
 * one with six. The JSO's „Abschlusskonzert" splits its work over two task lists („Vorbereitung",
 * „Vor Ort") and its documents over two link lists („Presse", „Verträge"). Demofest 2027 has no Termine and no „Spielstätte" type (so copying the
 * Tuchfabrik there creates the type); Demofest 2028 is empty — the obvious target to copy into.
 */
import type { Bereich, Contact, DocLink, Ev, Page, PageType, Season, SeasonSetup, Task } from './model';
import { dayOffset as d } from './model';

// ---------------------------------------------------------------- default templates

/** x and w in columns; y is the order key (see `Bereich.y`). Heights grow with the content. */
const B = (id: string, kind: Bereich['kind'], x: number, y: number, w: number, extra: Partial<Bereich> = {}): Bereich => ({
  id,
  kind,
  x,
  y,
  w,
  config: {},
  ...extra,
});

/**
 * Festival — the season's front page. Urgent first: what is late or due soon and what happens
 * next, both rolled up over the whole season. Then the roster („Alle Künstler", at any depth —
 * so Künstler A and B under Projekt X are on it too), then the festival's own to-dos with the
 * season documents beside them.
 */
const festivalTemplate = (): Bereich[] => [
  B('f-aufm', 'aufmerksamkeit', 0, 0, 7, { config: { rollup: true } }),
  // A whole season's Termine would run the rail far down the page — the template fixes its height.
  B('f-termine', 'termine', 7, 0, 5, { title: 'Nächste Termine', fixedH: 468, config: { rollup: true } }),
  B('f-kuenstler', 'unterseiten', 0, 6, 12, { config: { rollup: true, typeFilter: ['kuenstler'] } }),
  B('f-aufgaben', 'aufgaben', 0, 11, 8, { title: 'Festival-Aufgaben' }),
  B('f-docs', 'links', 8, 11, 4, { title: 'Dokumente' }),
];

/**
 * Künstler — lean. The projects and the people to call side by side at the top, the work below
 * with the reference documents (Rider, Vertrag, Pressefoto) in a right-hand rail. No Termine or
 * roll-ups by default: in real use they were hidden on most artist pages; „+ Bereich" has them.
 */
const kuenstlerTemplate = (): Bereich[] => [
  B('k-projekte', 'unterseiten', 0, 0, 8, { title: 'Projekte', config: { typeFilter: ['projekt'] } }),
  B('k-kontakte', 'kontakte', 8, 0, 4),
  B('k-aufgaben', 'aufgaben', 0, 5, 8),
  B('k-docs', 'links', 8, 5, 4, { title: 'Dokumente' }),
];

/**
 * Projekt — where the work happens. The named text Bereich „Technik & Ablauf" leads (every
 * project page in real use carries one), Termine and Kontakte as a rail beside it, then the task
 * table with the documents next to it. Statistik / Aufmerksamkeit were hidden on every project
 * page in real use, so they are not here.
 */
const projektTemplate = (): Bereich[] => [
  B('p-technik', 'notiz', 0, 0, 7, { title: 'Technik & Ablauf' }),
  B('p-termine', 'termine', 7, 0, 5),
  B('p-kontakte', 'kontakte', 7, 3, 5),
  B('p-aufgaben', 'aufgaben', 0, 6, 8),
  B('p-docs', 'links', 8, 6, 4, { title: 'Dokumente' }),
];

/** A user-defined type, seeded so the mockup shows one — and a Gruppe in a template. */
const spielstaetteTemplate = (): Bereich[] => [
  B('s-anfahrt', 'notiz', 0, 0, 6, { title: 'Anfahrt & Zugang' }),
  B('s-kontakte', 'kontakte', 6, 0, 6),
  B('s-technik', 'gruppe', 0, 4, 12, {
    title: 'Technik',
    children: [
      B('s-buehne', 'notiz', 0, 0, 0, { title: 'Bühne & Strom' }),
      B('s-plaene', 'links', 0, 0, 0, { title: 'Pläne' }),
    ],
  }),
  B('s-aufgaben', 'aufgaben', 0, 9, 12),
];

/** The three types every season has from the start, with the default templates. */
export function builtinTypes(): PageType[] {
  return [
    { id: 'festival', name: 'Festival', plural: 'Festivals', icon: '🎪', color: '#be123c', builtin: true, template: festivalTemplate() },
    { id: 'kuenstler', name: 'Künstler', plural: 'Künstler', icon: '🎤', color: '#2563eb', builtin: true, template: kuenstlerTemplate() },
    { id: 'projekt', name: 'Projekt', plural: 'Projekte', icon: '📋', color: '#059669', builtin: true, template: projektTemplate() },
  ];
}

function baseTypes(): PageType[] {
  return [
    ...builtinTypes(),
    { id: 'spielstaette', name: 'Spielstätte', plural: 'Spielstätten', icon: '🏛️', color: '#b45309', builtin: false, template: spielstaetteTemplate() },
  ];
}

/** A fresh season's task setup — what „Einrichtung übernehmen" replaces with the source season's. */
export function defaultSetup(): SeasonSetup {
  return {
    statuses: [
      { id: 'offen', label: 'Offen', cls: 'bg-neutral-100 text-neutral-600' },
      { id: 'arbeit', label: 'In Arbeit', cls: 'bg-sky-100 text-sky-800' },
      { id: 'warten', label: 'Wartet', cls: 'bg-violet-100 text-violet-800' },
      { id: 'erledigt', label: 'Erledigt', cls: 'bg-emerald-100 text-emerald-800' },
    ],
    categories: [],
    columns: [],
  };
}

/** Demofest's own setup, grown over the years — the thing nobody wants to rebuild every season. */
function demofestSetup(): SeasonSetup {
  return {
    statuses: [
      { id: 'offen', label: 'Offen', cls: 'bg-neutral-100 text-neutral-600' },
      { id: 'arbeit', label: 'In Arbeit', cls: 'bg-sky-100 text-sky-800' },
      { id: 'warten', label: 'Wartet auf Antwort', cls: 'bg-violet-100 text-violet-800' },
      { id: 'erledigt', label: 'Erledigt', cls: 'bg-emerald-100 text-emerald-800' },
    ],
    categories: ['Verträge', 'Technik', 'Logistik', 'Presse', 'Finanzen', 'Programm'],
    columns: [
      { id: 'col-budget', label: 'Budget', kind: 'Zahl' },
      { id: 'col-ort', label: 'Spielort', kind: 'Auswahl' },
    ],
  };
}

const CATEGORY_HINTS: [RegExp, string][] = [
  [/vertrag|honorar|gegenzeichnen|gema/i, 'Verträge'],
  [/rider|bühne|licht|flügel|technik|strom|toiletten|brandschutz|raumplan|instrumente/i, 'Technik'],
  [/hotel|shuttle|reise|catering|helfer|anreise/i, 'Logistik'],
  [/presse|plakat|anzeigen|programmheft|foto/i, 'Presse'],
  [/förder|ticket|budget|abrechnen/i, 'Finanzen'],
  [/programm|werkeinführung|ablauf|probenplan/i, 'Programm'],
];

function categorize(tasks: Task[]): Task[] {
  return tasks.map((t) => ({ ...t, category: CATEGORY_HINTS.find(([re]) => re.test(t.title))?.[1] }));
}

// ---------------------------------------------------------------- builders

let n = 0;
const id = (p: string) => `${p}${++n}`;

function page(
  pid: string,
  typeId: string,
  parentId: string | null,
  order: number,
  name: string,
  extra: Partial<Page> = {},
): Page {
  return { id: pid, typeId, parentId, order, name, layout: null, alsoUnder: [], texts: {}, ...extra };
}

const task = (pageId: string, title: string, status: Task['status'], due?: number, owner?: string, parentTaskId?: string): Task => ({
  id: id('t'),
  pageId,
  title,
  status,
  due: due === undefined ? undefined : d(due),
  owner,
  parentTaskId,
});

const ev = (pageId: string, title: string, start: string, kind: Ev['kind'], location?: string): Ev => ({
  id: id('e'),
  pageId,
  title,
  start,
  kind,
  location,
});

const contact = (pageId: string, name: string, role: string, email?: string, phone?: string): Contact => ({
  id: id('c'),
  pageId,
  name,
  role,
  email,
  phone,
});

const link = (pageId: string, label: string, url: string, note?: string): DocLink => ({
  id: id('l'),
  pageId,
  label,
  url,
  note,
});

// ---------------------------------------------------------------- Demofest 2026

function season2026(): Season {
  const pages: Page[] = [
    page('fest26', 'festival', null, 0, 'Demofest 2026', {
      notes: '10.–19. Juli · Kurstadt Bad Demohausen · 14 Spielorte, 38 Veranstaltungen',
    }),
    page('nq', 'kuenstler', 'fest26', 0, 'Nordlicht Quartett', {
      color: '#3a86c8',
      notes: 'Streichquartett aus Bergen · drittes Mal beim Festival · Management: Maren Hollstein',
    }),
    page('nq1', 'projekt', 'nq', 0, 'Eröffnungskonzert', {
      code: 'NQ1',
      notes: 'Haydn, Grieg und die Uraufführung „Polarlicht" · Großer Kursaal',
      texts: {
        'p-technik':
          'Bühne: Podest 6 × 4 m, vier Stühle ohne Armlehnen, eigene Notenpulte.\nLicht: warmes Konzertlicht, kein Nebel, Saallicht auf 30 %.\n\n17:30  Einlass Technik\n18:00  Anspielprobe (45 Min.)\n19:30  Beginn, Begrüßung durch die Intendanz\n20:25  Pause (20 Min.) nach der Uraufführung\n21:15  Ende, danach Empfang im Foyer',
      },
    }),
    page('nq2', 'projekt', 'nq', 1, 'Schulworkshop', {
      code: 'NQ2',
      notes: 'Zwei Workshops mit dem Gymnasium am Wall, Klassen 9 und 10',
      texts: {
        'p-technik':
          'Raum 104 (Musiksaal), Beamer vorhanden, Flügel nicht nötig.\n2 × 90 Minuten, dazwischen 15 Min. Pause.\nInstrumente bleiben über Mittag im Raum — Hausmeister schließt ab.',
      },
    }),
    page('ds', 'kuenstler', 'fest26', 1, 'Duo Sonnenfeld', {
      color: '#d9822b',
      notes: 'Gitarre & Gesang · Anfrage für eine Matinee, noch ohne Projekt',
    }),
    page('px', 'projekt', 'fest26', 2, 'Projekt X', {
      code: 'PX',
      color: '#c2417a',
      notes: 'Crossover zweier Ensembles · Leitung Festivalbüro · gemeinsame Generalprobe am Vortag',
      texts: {
        'p-technik':
          'Zwei Ensembles, eine Bühne: Umbau zwischen Teil Z und Teil Y in 15 Minuten.\nGemeinsame Generalprobe am Vortag, 14–18 Uhr, Alte Tuchfabrik.',
      },
      // Projekt X has its own layout: the template plus „Beteiligte Künstler" on top.
      layout: [
        B('px-kuenstler', 'unterseiten', 0, 0, 12, { title: 'Beteiligte Künstler', config: { typeFilter: ['kuenstler'] } }),
        B('p-technik', 'notiz', 0, 4, 7, { title: 'Technik & Ablauf' }),
        B('p-termine', 'termine', 7, 4, 5, { config: { rollup: true } }),
        B('p-kontakte', 'kontakte', 7, 7, 5),
        B('p-aufgaben', 'aufgaben', 0, 10, 8),
        B('p-docs', 'links', 8, 10, 4, { title: 'Dokumente' }),
      ],
    }),
    page('ka', 'kuenstler', 'px', 0, 'Künstler A', {
      color: '#8e5bd3',
      notes: 'Perkussionsensemble · bringt eigenes Instrumentarium mit (1 Sprinter)',
    }),
    page('pz', 'projekt', 'ka', 0, 'Projekt Z', {
      code: 'PZ',
      notes: 'Teil 1 des Crossover-Abends · Arena-Aufbau',
      texts: {
        'p-technik':
          'Arena-Aufbau, Publikum auf drei Seiten.\nTon: 2 Funkstrecken, ein Monitorweg fürs Ensemble.\nLicht: 4 Cues, Blackout am Schluss.',
      },
    }),
    page('kb', 'kuenstler', 'px', 1, 'Künstler B', {
      color: '#2fa67a',
      notes: 'Vokalensemble, 8 Stimmen · Tourmanagement über B. Marquardt',
    }),
    page('py', 'projekt', 'kb', 0, 'Projekt Y', {
      code: 'PY',
      notes: 'Teil 2 des Crossover-Abends · durchgehend ohne Pause',
      texts: {
        'p-technik': 'Moderation führt ein, danach durchgehend ca. 70 Minuten.\nAufstellung im Halbkreis, 8 Mikrofone auf Stativ.',
      },
    }),
    page('jso', 'kuenstler', 'fest26', 3, 'Jugendsinfonieorchester', {
      color: '#0f8b8d',
      notes: '80 Jugendliche, sechs Formate über das ganze Festival verteilt',
    }),
    page('jso1', 'projekt', 'jso', 0, 'Abschlusskonzert', {
      code: 'JSO1',
      notes: 'Großer Kursaal · 80 Mitwirkende · Abschluss des Festivals',
      texts: {
        'p-technik':
          'Bühne auf volle Tiefe erweitern, Podeste für Bläser und Schlagwerk.\nStuhlplan nach Orchesteraufstellung, 2 Reserve-Stühle je Gruppe.\nGeneralprobe am Vortag 15–18 Uhr.',
      },
      // Two task lists and two link lists on one page — several Bereiche of one kind.
      layout: [
        B('p-technik', 'notiz', 0, 0, 7, { title: 'Technik & Ablauf' }),
        B('p-termine', 'termine', 7, 0, 5),
        B('p-kontakte', 'kontakte', 7, 3, 5),
        B('p-aufgaben', 'aufgaben', 0, 6, 8, { title: 'Vorbereitung' }),
        B('p-docs', 'links', 8, 6, 4, { title: 'Presse' }),
        B('jso1-vorort', 'aufgaben', 0, 9, 8, { title: 'Vor Ort' }),
        B('jso1-vertraege', 'links', 8, 9, 4, { title: 'Verträge' }),
      ],
    }),
    page('jso2', 'projekt', 'jso', 1, 'Kinderkonzert', { code: 'JSO2' }),
    page('jso3', 'projekt', 'jso', 2, 'Offene Probe', { code: 'JSO3' }),
    page('jso4', 'projekt', 'jso', 3, 'Kammermusik im Park', { code: 'JSO4' }),
    page('jso5', 'projekt', 'jso', 4, 'Dirigierworkshop', { code: 'JSO5' }),
    page('jso6', 'projekt', 'jso', 5, 'Instrumentenkarussell', { code: 'JSO6' }),
    page('tuch', 'spielstaette', 'fest26', 4, 'Alte Tuchfabrik', {
      notes: 'Industriehalle, 420 Plätze unbestuhlt · Spielort für Projekt X',
      texts: {
        's-anfahrt':
          'Anlieferung über Hof B, Einfahrt Weberstraße, max. 7,5 t.\nKünstlerparkplätze: 6 Stellplätze vor Halle 2.\nSchlüssel beim Hallenmeister, ab 8 Uhr.',
        's-buehne':
          'Bühne 10 × 8 m, Höhe 1 m.\nHängepunkte 12 × 250 kg.\nStrom: 2 × 63 A CEE, 4 × 32 A CEE, Schuko an allen Seiten.',
      },
    }),
  ];

  const tasks: Task[] = [];
  const t = (...a: Parameters<typeof task>) => {
    const x = task(...a);
    tasks.push(x);
    return x.id;
  };
  const heft = t('fest26', 'Programmheft in Druck geben', 'arbeit', 9, 'Mira');
  t('fest26', 'Korrekturlauf Texte', 'erledigt', -2, 'Mira', heft);
  t('fest26', 'Anzeigen der Sponsoren einsammeln', 'offen', 3, 'Lena', heft);
  t('fest26', 'Ticketkontingente mit Vorverkaufsstelle prüfen', 'offen', -3, 'Lena');
  t('fest26', 'Helferplan Wochenende 1', 'offen', 16, 'Jonas');
  t('fest26', 'Shuttle Bahnhof ↔ Kursaal anfragen', 'warten', 20, 'Tobias');
  t('fest26', 'Plakatierung Innenstadt beauftragen', 'erledigt', -10, 'Jonas');

  t('nq', 'Technical Rider anfordern', 'erledigt', -14, 'Lena');
  t('nq', 'Hotel für 4 Personen buchen (3 Nächte)', 'arbeit', 5, 'Jonas');
  t('nq', 'Pressefoto in Druckqualität', 'offen', -1, 'Mira');
  t('nq', 'Vertrag gegenzeichnen', 'warten', 2, 'Lena');

  t('nq1', 'Programmfolge festlegen', 'erledigt', -6, 'Mira');
  const texte = t('nq1', 'Programmtexte von der Dramaturgie', 'arbeit', 4, 'Mira');
  t('nq1', 'Werkeinführung zur Uraufführung', 'offen', 4, 'Mira', texte);
  t('nq1', 'Abendspielleitung einteilen', 'offen', 12, 'Tobias');
  t('nq1', 'Flügel stimmen lassen (Steinway D)', 'offen', 38);
  t('nq1', 'GEMA-Meldung', 'offen', 45);

  t('nq2', 'Schulen anschreiben', 'erledigt', -20, 'Lena');
  t('nq2', 'Einverständniserklärungen der Eltern sammeln', 'offen', -4, 'Lena');
  t('nq2', 'Raumplan mit Hausmeister abstimmen', 'offen', 7, 'Jonas');

  t('ds', 'Termin für die Matinee anbieten', 'offen', 6, 'Lena');
  t('ds', 'Honorarvorstellung klären', 'warten', 10);

  t('px', 'Probenplan beider Ensembles abgleichen', 'arbeit', 3, 'Tobias');
  t('px', 'Fördermittelantrag Kulturstiftung', 'offen', -2, 'Mira');
  t('px', 'Gemeinsame Pressemitteilung', 'offen', 18, 'Mira');

  t('ka', 'Reisekosten abrechnen', 'offen', 11, 'Jonas');
  t('kb', 'Instrumentenliste anfordern', 'arbeit', 1, 'Jonas');

  t('pz', 'Bühnenplan Z skizzieren', 'offen', 8, 'Tobias');
  t('pz', 'Licht-Cues mit der Technik besprechen', 'offen', 13, 'Tobias');
  t('py', 'Ablauf Y mit der Moderation abstimmen', 'offen', 0, 'Mira');
  t('py', 'Catering Künstlergarderobe', 'erledigt', -1, 'Jonas');

  t('jso', 'Probenräume für 80 Personen', 'arbeit', 6, 'Jonas');
  // „Vorbereitung" is the page's primary task list: these carry no key.
  t('jso1', 'Programmfolge mit der Dirigentin', 'offen', 10, 'Mira');
  t('jso1', 'Notenmaterial beim Verlag ausleihen', 'erledigt', -8, 'Lena');
  const eltern = t('jso1', 'Elternbrief zur Generalprobe', 'arbeit', 14, 'Lena');
  t('jso1', 'Rücklauf der Einverständnisse', 'offen', 21, 'Lena', eltern);
  // „Vor Ort" — keyed.
  const vorOrt = (title: string, status: Task['status'], due?: number, owner?: string, parent?: string) => {
    const tid = t('jso1', title, status, due, owner, parent);
    tasks.find((x) => x.id === tid)!.bereichKey = 'jso1-vorort';
    return tid;
  };
  vorOrt('Stuhlplan Bühne (80 Plätze)', 'offen', 30, 'Tobias');
  const aufsicht = vorOrt('Aufsicht für Minderjährige einteilen', 'offen', 32, 'Jonas');
  vorOrt('Liste der Lehrkräfte mit Telefonnummer', 'offen', 32, 'Jonas', aufsicht);
  vorOrt('Blumen für die Dirigentin', 'offen', 44, 'Mira');
  t('jso2', 'Moderation Kinderkonzert anfragen', 'offen', 12, 'Lena');
  t('jso5', 'Teilnehmerliste schließen', 'offen', -1, 'Lena');

  t('tuch', 'Brandschutzbegehung', 'offen', 21, 'Tobias');
  t('tuch', 'Mobile Toiletten bestellen', 'arbeit', 15, 'Jonas');

  const events: Ev[] = [
    ev('fest26', 'Vorverkaufsstart', d(3), 'Frist'),
    ev('fest26', 'Pressekonferenz', d(12, '10:00'), 'Presse', 'Rathaus, Ratssaal'),
    ev('fest26', 'Helfertreffen', d(27, '18:30'), 'Treffen', 'Festivalbüro'),
    ev('nq', 'Anreise Nordlicht Quartett', d(40, '15:10'), 'Anreise', 'Bahnhof Bad Demohausen'),
    ev('nq1', 'Anspielprobe', d(41, '18:00'), 'Probe', 'Großer Kursaal'),
    ev('nq1', 'Eröffnungskonzert', d(41, '19:30'), 'Konzert', 'Großer Kursaal'),
    ev('nq2', 'Workshop Gymnasium am Wall', d(42, '09:00'), 'Workshop', 'Raum 104'),
    ev('px', 'Kick-off Projekt X', d(5, '16:00'), 'Treffen', 'Festivalbüro'),
    ev('pz', 'Probe Projekt Z', d(30, '11:00'), 'Probe', 'Alte Tuchfabrik'),
    ev('py', 'Aufführung Projekt Y', d(44, '20:00'), 'Konzert', 'Alte Tuchfabrik'),
    ev('tuch', 'Technische Begehung', d(9, '10:00'), 'Treffen', 'Halle 2'),
    ev('jso1', 'Generalprobe Abschlusskonzert', d(45, '15:00'), 'Probe', 'Großer Kursaal'),
    ev('jso1', 'Abschlusskonzert', d(46, '18:00'), 'Konzert', 'Großer Kursaal'),
  ];

  const contacts: Contact[] = [
    contact('fest26', 'Festivalbüro', 'Zentrale', 'buero@demofest.example', '+49 5555 1000'),
    contact('fest26', 'Tobias Rehm', 'Produktionsleitung', 'tobias@demofest.example', '+49 151 555 0142'),
    contact('nq', 'Maren Hollstein', 'Management', 'maren@nordlicht-artists.example', '+47 555 01 234'),
    contact('nq', 'Ole Vik', '1. Violine, Sprecher', 'ole.vik@example.org'),
    contact('nq1', 'Jana Reuter', 'Abendspielleitung', undefined, '+49 151 555 0188'),
    contact('nq2', 'Frau Akgül', 'Musiklehrerin', 'akguel@gymnasium-am-wall.example'),
    contact('nq2', 'Herr Dombrowski', 'Hausmeister', undefined, '+49 5555 2231'),
    contact('ds', 'Clara Sonnenfeld', 'Gesang & Booking', 'clara@duo-sonnenfeld.example'),
    contact('px', 'Tobias Rehm', 'Projektleitung', 'tobias@demofest.example'),
    contact('ka', 'Agentur Weitblick', 'Booking', 'booking@weitblick.example'),
    contact('kb', 'B. Marquardt', 'Tourmanagement', 'marquardt@example.org', '+49 160 555 0199'),
    contact('pz', 'Kai Lenz', 'Licht', undefined, '+49 170 555 0110'),
    contact('tuch', 'Gerd Pohl', 'Hallenmeister', undefined, '+49 5555 7781'),
    contact('tuch', 'Haustechnik', 'Strom & Rigging', 'technik@tuchfabrik.example'),
    contact('jso1', 'Dr. Ilka Brandt', 'Dirigentin', 'brandt@jso.example'),
  ];

  const links: DocLink[] = [
    link('fest26', 'Programmheft 2026 (Entwurf)', 'https://example.org/programmheft-2026.pdf', 'Stand Korrekturlauf 2'),
    link('fest26', 'Hallenplan Kursaal', 'https://example.org/kursaal-plan.pdf'),
    link('fest26', 'Helferliste', 'https://example.org/helferliste', 'Tabelle, alle Schichten'),
    link('nq', 'Technical Rider 2026', 'https://example.org/nq-rider.pdf'),
    link('nq', 'Pressemappe', 'https://example.org/nq-presse.zip', 'Fotos, Bio, Logo'),
    link('nq', 'Vertrag (Entwurf)', 'https://example.org/nq-vertrag.pdf'),
    link('nq1', 'Saalplan Großer Kursaal', 'https://example.org/saalplan.pdf'),
    link('nq1', 'Programmfolge', 'https://example.org/nq1-programm'),
    link('nq2', 'Anmeldeliste Schulen', 'https://example.org/anmeldung-schulen'),
    link('px', 'Konzeptpapier Projekt X', 'https://example.org/px-konzept.pdf'),
    link('pz', 'Bühnenskizze Z', 'https://example.org/pz-buehne.pdf'),
    link('tuch', 'Grundriss Halle 2', 'https://example.org/tuchfabrik-grundriss.pdf'),
    link('tuch', 'Hängepunkte', 'https://example.org/tuchfabrik-rigging.pdf'),
    // „Presse" is the primary link list; „Verträge" is keyed.
    link('jso1', 'Pressetext Abschlusskonzert', 'https://example.org/jso1-pressetext.docx', 'Freigabe durch die Dirigentin'),
    link('jso1', 'Fotos Generalprobe 2025', 'https://example.org/jso-fotos-2025.zip'),
    { ...link('jso1', 'Saalmiete Großer Kursaal', 'https://example.org/kursaal-miete.pdf', 'Vertrag, unterschrieben'), bereichKey: 'jso1-vertraege' },
    { ...link('jso1', 'Honorar Dirigentin', 'https://example.org/jso1-honorar.pdf'), bereichKey: 'jso1-vertraege' },
  ];

  return {
    id: 's2026',
    label: 'Demofest 2026',
    period: '10.–19. Juli 2026',
    setup: demofestSetup(),
    types: baseTypes(),
    pages,
    tasks: categorize(tasks),
    events,
    contacts,
    links,
  };
}

// ---------------------------------------------------------------- Demofest 2027

/**
 * Early planning: a smaller tree and — as in one real season — no Termine at all yet. Set up
 * before the Spielstätte type existed, so copying a Spielstätte here has to bring the type along.
 */
function season2027(): Season {
  const pages: Page[] = [
    page('fest27', 'festival', null, 0, 'Demofest 2027', { notes: 'Planung läuft · Zeitraum noch offen' }),
    page('nq27', 'kuenstler', 'fest27', 0, 'Nordlicht Quartett', { color: '#3a86c8', notes: 'Zusage für 2027, Programm offen' }),
    page('nq27a', 'projekt', 'nq27', 0, 'Jubiläumsprogramm', {
      code: 'NQ1',
      notes: '10 Jahre Nordlicht beim Demofest',
      texts: { 'p-technik': 'Noch offen — Ideen: Open-Air im Kurpark, Gastsolist.' },
    }),
    page('kl', 'kuenstler', 'fest27', 1, 'Kinderchor Lindenhof', { color: '#d4a017', notes: 'Anfrage über die Musikschule' }),
    page('kl1', 'projekt', 'kl', 0, 'Mitsingkonzert', { code: 'KL1', notes: 'Familienkonzert am Sonntagvormittag' }),
  ];
  const tasks: Task[] = [
    task('fest27', 'Zeitraum mit dem Kurbetrieb festlegen', 'arbeit', 14, 'Lena'),
    task('fest27', 'Förderantrag Land stellen', 'offen', 30, 'Mira'),
    task('nq27', 'Programmideen sammeln', 'offen', 21, 'Mira'),
    task('kl', 'Probenzeiten mit der Musikschule klären', 'offen', 9, 'Jonas'),
  ];
  const contacts: Contact[] = [
    contact('nq27', 'Maren Hollstein', 'Management', 'maren@nordlicht-artists.example'),
    contact('kl', 'Musikschule Lindenhof', 'Chorleitung', 'chor@musikschule-lindenhof.example'),
  ];
  const links: DocLink[] = [
    link('fest27', 'Rückblick 2026', 'https://example.org/rueckblick-2026.pdf'),
    link('fest27', 'Budget 2027 (Entwurf)', 'https://example.org/budget-2027'),
    link('nq27', 'Repertoireliste', 'https://example.org/nq-repertoire.pdf'),
  ];
  return {
    id: 's2027',
    label: 'Demofest 2027',
    period: 'Juli 2027, Zeitraum offen',
    setup: demofestSetup(),
    types: builtinTypes(),
    pages,
    tasks: categorize(tasks),
    events: [],
    contacts,
    links,
  };
}

// ---------------------------------------------------------------- Demofest 2028 (leer)

/** Nothing but the festival page — the obvious target for „Kopieren nach Saison…". */
function season2028(): Season {
  return {
    id: 's2028',
    label: 'Demofest 2028 (leer)',
    setup: defaultSetup(),
    types: builtinTypes(),
    pages: [page('fest28', 'festival', null, 0, 'Demofest 2028', { notes: 'Noch leer — Seiten aus 2026 oder 2027 hierher kopieren' })],
    tasks: [],
    events: [],
    contacts: [],
    links: [],
  };
}

export function seedSeasons(): Season[] {
  n = 0;
  return [season2026(), season2027(), season2028()];
}
