import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { extractPageStructure } from '../src/extract/structure.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(__dirname, 'fixtures/structure.html'), 'utf8');
const pageUrl = 'https://example.com/page';

function findSection(structure, type) {
  return structure.sections.find((s) => s.type === type);
}

function findSections(structure, type) {
  return structure.sections.filter((s) => s.type === type);
}

test('extractPageStructure detects sections in document order with correct types', () => {
  const structure = extractPageStructure(html, pageUrl);
  const types = structure.sections.map((s) => s.type);
  assert.deepEqual(types, [
    'header',
    'nav',
    'hero',
    'gallery',
    'about',
    'contact',
    'testimonials',
    'faq',
    'cards',
    'section',
    'team',
    'footer',
    'uncategorized',
    'uncategorized',
    'uncategorized',
  ]);
  structure.sections.forEach((section, index) => assert.equal(section.order, index));
});

test('extractPageStructure labels sections from their first heading, falling back to type', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.equal(findSection(structure, 'hero').label, 'Welcome to Acme');
  assert.equal(findSection(structure, 'gallery').label, 'Our Work');
  assert.equal(findSection(structure, 'header').label, 'header');
  assert.equal(findSection(structure, 'nav').label, 'nav');
});

test('extractPageStructure captures gallery images with correct order', () => {
  const structure = extractPageStructure(html, pageUrl);
  const gallery = findSection(structure, 'gallery');
  assert.equal(gallery.images.length, 3);
  assert.deepEqual(
    gallery.images.map((img) => img.order),
    [0, 1, 2],
  );
  assert.ok(gallery.images.every((img) => img.url.startsWith('https://example.com/gallery-')));
});

test('extractPageStructure captures hero heading', () => {
  const structure = extractPageStructure(html, pageUrl);
  const hero = findSection(structure, 'hero');
  assert.deepEqual(hero.headings, [{ level: 1, text: 'Welcome to Acme' }]);
});

test('extractPageStructure populates top-level navLinks from the nav section', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.equal(structure.navLinks.length, 8);
  assert.ok(structure.navLinks.some((l) => l.url === 'https://example.com/about' && l.text === 'About'));
});

test('extractPageStructure builds a hierarchical navTree preserving parent/child nesting', () => {
  const structure = extractPageStructure(html, pageUrl);
  const byText = (items, text) => items.find((item) => item.text === text);

  assert.equal(structure.navTree.length, 5);

  const about = byText(structure.navTree, 'About');
  assert.equal(about.url, 'https://example.com/about');
  assert.equal(about.children, undefined);

  const services = byText(structure.navTree, 'Services');
  assert.equal(services.url, 'https://example.com/services');
  assert.deepEqual(
    services.children.map((c) => ({ url: c.url, text: c.text })),
    [
      { url: 'https://example.com/services/consulting', text: 'Consulting' },
      { url: 'https://example.com/services/design', text: 'Design' },
    ],
  );

  const contact = byText(structure.navTree, 'Contact');
  assert.equal(contact.url, 'https://example.com/contact');
});

test('extractPageStructure captures a Bootstrap-style dropdown toggle with a placeholder href as a parent with a null url', () => {
  const structure = extractPageStructure(html, pageUrl);
  const resources = structure.navTree.find((item) => item.text === 'Resources');
  assert.ok(resources);
  assert.equal(resources.url, null);
  assert.deepEqual(
    resources.children.map((c) => ({ url: c.url, text: c.text })),
    [{ url: 'https://example.com/resources/guides', text: 'Guides' }],
  );
});

test('extractPageStructure captures a button-based dropdown toggle (no anchor) by its text', () => {
  const structure = extractPageStructure(html, pageUrl);
  const more = structure.navTree.find((item) => item.text === 'More');
  assert.ok(more);
  assert.equal(more.url, null);
  assert.deepEqual(
    more.children.map((c) => ({ url: c.url, text: c.text })),
    [{ url: 'https://example.com/more/faq', text: 'FAQ' }],
  );
});

test('extractPageStructure still exposes the flat nav.links array unchanged alongside navTree', () => {
  const structure = extractPageStructure(html, pageUrl);
  const nav = findSection(structure, 'nav');
  assert.ok(nav.links.some((l) => l.url === 'https://example.com/services/consulting'));
  assert.ok(Array.isArray(nav.navTree));
});

test('extractPageStructure claims a <nav> nested inside <header> as its own section, not swallowed by the wrapper', () => {
  const structure = extractPageStructure(html, pageUrl);
  const header = findSection(structure, 'header');
  const nav = findSection(structure, 'nav');
  assert.ok(header, 'header section should still be claimed');
  assert.ok(nav, 'nav nested inside header should still be claimed as its own section');
  assert.equal(nav.navTree.length, 5);
  assert.ok(!header.links.some((l) => l.url === 'https://example.com/about'), "header's own links must exclude the nested nav's items");
});

test('extractPageStructure collects deduped socialLinks across sections, excluding mailto', () => {
  const structure = extractPageStructure(html, pageUrl);
  const platforms = structure.socialLinks.map((l) => l.platform);
  assert.ok(platforms.includes('facebook'));
  assert.ok(platforms.includes('instagram'));
  assert.ok(platforms.includes('twitter'));
  assert.ok(platforms.includes('youtube'));
  assert.ok(!structure.socialLinks.some((l) => l.url.startsWith('mailto:')));

  const urls = structure.socialLinks.map((l) => l.url);
  assert.equal(new Set(urls).size, urls.length);
});

test('extractPageStructure detects the logo image and its alt text', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.ok(structure.logo);
  assert.equal(structure.logo.url, 'https://example.com/logo.png');
  assert.equal(structure.logo.alt, 'Acme Logo');
});

test('extractPageStructure picks the file named like the logo over a certification mark (balcoppan)', () => {
  const page = `<html><body><table><tr><td><img src="images/logo_balcoppan.jpg" alt="Fábrica de equipos para pesaje electrónico" width="200" height="54"></td></tr>
    <tr><td><img src="images/logo%20ISO%209001%20BVQI.jpg" alt="Logo ISO 9001 BVQI" width="169" height="78"></td></tr></table></body></html>`;
  const structure = extractPageStructure(page, 'http://balcoppan.com.ar/');
  assert.equal(structure.logo.url, 'http://balcoppan.com.ar/images/logo_balcoppan.jpg');
});

test('extractPageStructure picks the self-named logo over an icon whose id contains "logo" (metalurgicafridman)', () => {
  const page = `<html><body><div id="header"><a href="index.php"><img src="css/images/logo.png" alt="Logo EMF - Establecimiento Metalúrgico Fridman - Empresa Certificada ISO 9001-2008 - Ir a HOME"></a></div>
    <div id="contact"><h3><img id="contactSec_logo" src="css/images/form-mail-sm.png">Formulario de Contacto</h3></div></body></html>`;
  const structure = extractPageStructure(page, 'http://metalurgicafridman.com.ar/');
  assert.equal(structure.logo.url, 'http://metalurgicafridman.com.ar/css/images/logo.png');
});

test('extractPageStructure classifies the youtube iframe as a video, excludes the maps iframe', () => {
  const structure = extractPageStructure(html, pageUrl);
  const testimonials = findSection(structure, 'testimonials');
  assert.equal(testimonials.videos.length, 1);
  assert.equal(testimonials.videos[0].source, 'youtube-embed');

  const allVideos = structure.sections.flatMap((s) => s.videos);
  assert.ok(!allVideos.some((v) => v.url.includes('google.com/maps')));
});

test('extractPageStructure captures a lazy-loaded iframe video via data-src fallback', () => {
  const structure = extractPageStructure(html, pageUrl);
  const hero = findSection(structure, 'hero');
  const lazyVideo = hero.videos.find((v) => v.url === 'https://player.vimeo.com/video/999');
  assert.ok(lazyVideo);
  assert.equal(lazyVideo.source, 'vimeo-embed');
});

test('extractPageStructure treats iframe src="about:blank" as a placeholder and falls back to data-src', () => {
  const structure = extractPageStructure(html, pageUrl);
  const hero = findSection(structure, 'hero');
  const blankVideo = hero.videos.find((v) => v.url === 'https://player.vimeo.com/video/54321');
  assert.ok(blankVideo);
  assert.equal(blankVideo.source, 'vimeo-embed');
});

test('extractPageStructure gives each section its own scoped body text', () => {
  const structure = extractPageStructure(html, pageUrl);
  const about = findSection(structure, 'about');
  assert.equal(about.text, 'About Us\nWe build things.\nFast turnaround\nFair pricing\nNo hidden fees\nFriendly team');
  assert.ok(about.text.includes('Fast turnaround'));
  assert.equal(findSection(structure, 'footer').text, 'Twitter X YouTube\n© 2026 Acme Inc.\n555-010-2020');
});

test('extractPageStructure includes link text in a section\'s body text', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.equal(findSection(structure, 'contact').text, 'Contact Us\nFacebook Instagram Email us Call us Email');
});

test('extractPageStructure captures deduped tel/mailto contacts for a section, in document order', () => {
  const structure = extractPageStructure(html, pageUrl);
  const contact = findSection(structure, 'contact');
  assert.deepEqual(contact.contacts, [
    { type: 'mailto', value: 'hello@acme.com', label: 'Email us' },
    { type: 'tel', value: '+15550102020', label: 'Call us' },
  ]);
});

test('extractPageStructure normalizes a bare tel: href to digits only', () => {
  const structure = extractPageStructure(html, pageUrl);
  const footer = findSection(structure, 'footer');
  assert.deepEqual(footer.contacts, [{ type: 'tel', value: '5550102020', label: '555-010-2020' }]);
});

test('extractPageStructure gives a section with no tel/mailto anchors an empty contacts array', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.deepEqual(findSection(structure, 'hero').contacts, []);
});

test('extractPageStructure keeps tel/mailto hrefs out of a section\'s links array', () => {
  const structure = extractPageStructure(html, pageUrl);
  const contact = findSection(structure, 'contact');
  assert.ok(!contact.links.some((l) => l.url.startsWith('tel:') || l.url.startsWith('mailto:')));
});

test('extractPageStructure excludes a <form>\'s labels, buttons, links, images, and headings from its containing section entirely', () => {
  const structure = extractPageStructure(html, pageUrl);
  const contact = findSection(structure, 'contact');

  assert.ok(!contact.text.includes('Send us a message'));
  assert.ok(!contact.text.includes('Your name'));
  assert.ok(!contact.text.includes('Submit'));
  assert.ok(!contact.headings.some((h) => h.text === 'Send us a message'));
  assert.ok(!contact.links.some((l) => l.url === 'https://example.com/privacy'));
  assert.ok(!contact.images.some((img) => img.url === 'https://example.com/form-icon.png'));
});

test('extractPageStructure captures a section\'s contact-form fields, in document order, with no values', () => {
  const structure = extractPageStructure(html, pageUrl);
  const contact = findSection(structure, 'contact');

  assert.deepEqual(contact.form, {
    fields: [
      { label: 'Name', type: 'text', required: true },
      { label: 'Email', type: 'email', required: false },
      { label: 'Your message', type: 'textarea', required: true },
      { label: 'topic', type: 'select', required: false },
    ],
  });
  assert.ok(!contact.form.fields.some((field) => 'value' in field));
  const serialized = JSON.stringify(contact.form);
  assert.ok(!serialized.includes('prefilled@example.com'));
  assert.ok(!serialized.includes('csrf'));
});

test('extractPageStructure gives a section with no <form> a null form', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.equal(findSection(structure, 'hero').form, null);
});

test('extractPageStructure produces no section at all for a bare <form> outside any landmark', () => {
  const structure = extractPageStructure(html, pageUrl);
  const uncategorized = findSections(structure, 'uncategorized');

  assert.equal(uncategorized.length, 3);
  assert.ok(!uncategorized.some((s) => s.text.includes('Subscribe') || s.text.includes('Email')));
});

test('extractPageStructure claims a role="list" card grid as its own "cards" section, even with no recognizable classes', () => {
  const structure = extractPageStructure(html, pageUrl);
  const cards = findSection(structure, 'cards');
  assert.ok(cards);
  assert.equal(cards.cards.length, 2);
});

test('extractPageStructure resolves a Wix <wow-image>\'s real (full-resolution) url from its data-image-info JSON', () => {
  const structure = extractPageStructure(html, pageUrl);
  const cards = findSection(structure, 'cards');
  const sparrow = cards.cards.find((c) => c.text === 'Sparrow Beginnings');
  assert.ok(sparrow);
  assert.equal(sparrow.image, 'https://static.wixstatic.com/media/89d44b_abc~mv2_d_5760_3840.jpg');
  assert.equal(sparrow.url, 'https://example.com/sparrow-beginnings');
});

test('extractPageStructure falls back to a plain <img> for a card with no <wow-image>, and to a null url when the card has no link', () => {
  const structure = extractPageStructure(html, pageUrl);
  const cards = findSection(structure, 'cards');
  const legacy = cards.cards.find((c) => c.text === 'The Legacy');
  assert.ok(legacy);
  assert.equal(legacy.image, 'https://example.com/legacy.jpg');
  assert.equal(legacy.url, null);
});

test('extractPageStructure puts the stray body-level image in its own uncategorized section', () => {
  const structure = extractPageStructure(html, pageUrl);
  const uncategorized = findSections(structure, 'uncategorized').find((s) =>
    s.images.some((img) => img.url === 'https://example.com/stray.jpg'),
  );
  assert.ok(uncategorized);
  assert.equal(uncategorized.label, 'uncategorized');
  assert.equal(uncategorized.selectorPath, 'body > img');
  assert.equal(uncategorized.text, '');
});

test('extractPageStructure claims a nested <section> inside a wrapping <main> instead of letting <main> swallow it', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.equal(structure.sections.some((s) => s.type === 'main'), false);

  const blockA = findSection(structure, 'section');
  assert.ok(blockA);
  assert.equal(blockA.selectorPath, 'body > main > section:nth-of-type(1)');
  assert.equal(blockA.label, 'Special Offer');
  assert.equal(blockA.text, 'Special Offer\nSave today.');
});

test('extractPageStructure dissolves a wrapper section that itself contains an already-claimed landmark, instead of double-counting it', () => {
  const structure = extractPageStructure(html, pageUrl);

  const team = findSection(structure, 'team');
  assert.ok(team);
  assert.equal(team.label, 'Meet the Team');
  assert.ok(team.images.some((img) => img.url === 'https://example.com/team-1.jpg'));

  // section.block-b (wrapping the team div) is never claimed in its own right, so its own
  // stray paragraph — not part of any claimed landmark — falls through to its own uncategorized
  // section, scoped to just that paragraph rather than merged with unrelated stray content.
  const uncategorizedSections = findSections(structure, 'uncategorized');
  const strayParagraph = uncategorizedSections.find((s) => s.text.includes('See our latest work below.'));
  assert.ok(strayParagraph);
  assert.equal(strayParagraph.selectorPath, 'body > main > section:nth-of-type(2) > p');

  // it's a distinct section from the unrelated stray image elsewhere in the body...
  const strayImage = uncategorizedSections.find((s) => s.images.some((img) => img.url === 'https://example.com/stray.jpg'));
  assert.ok(strayImage);
  assert.notEqual(strayParagraph.order, strayImage.order);
  assert.ok(!strayParagraph.text.includes('stray'));

  // ...and it isn't duplicated onto the team section itself.
  assert.ok(!team.text.includes('See our latest work below.'));
});

test('extractPageStructure flattens a nested list into its parent list\'s items, in document order', () => {
  const structure = extractPageStructure(html, pageUrl);
  const about = findSection(structure, 'about');
  assert.deepEqual(about.listItems, [
    { ordered: false, items: ['Fast turnaround', 'Fair pricing', 'No hidden fees', 'Friendly team'] },
  ]);
});

test('extractPageStructure captures an ordered list as its own listItems entry', () => {
  const structure = extractPageStructure(html, pageUrl);
  const testimonials = findSection(structure, 'testimonials');
  assert.deepEqual(testimonials.listItems, [{ ordered: true, items: ['Step one', 'Step two'] }]);
});

test('extractPageStructure gives a section with no lists an empty listItems array', () => {
  const structure = extractPageStructure(html, pageUrl);
  assert.deepEqual(findSection(structure, 'hero').listItems, []);
});

test('extractPageStructure excludes a list inside a <form> from listItems entirely', () => {
  const structure = extractPageStructure(html, pageUrl);
  const contact = findSection(structure, 'contact');
  assert.ok(!JSON.stringify(contact.listItems).includes('form-only item'));
});

test('extractPageStructure includes the nav section\'s top-level labels in listItems', () => {
  const structure = extractPageStructure(html, pageUrl);
  const nav = findSection(structure, 'nav');
  assert.equal(nav.listItems.length, 1);
  ['About', 'Services', 'Resources', 'More', 'Contact'].forEach((label) => {
    assert.ok(nav.listItems[0].items.includes(label), `expected listItems to include ${label}`);
  });
});

test('extractPageStructure does not leak an excluded <form>\'s text into an enclosing listItems entry', () => {
  const structure = extractPageStructure(html, pageUrl);
  const faq = findSection(structure, 'faq');
  assert.deepEqual(faq.listItems, [{ ordered: false, items: ['Shipping'] }]);
});

test('extractPageStructure omits a list whose items have no text (e.g. icon-only) from listItems', () => {
  const structure = extractPageStructure(html, pageUrl);
  const footer = findSection(structure, 'footer');
  assert.deepEqual(footer.listItems, []);
});

test('extractPageStructure keeps line breaks between blocks and <br>s in section text', () => {
  const page = '<body><section><h2>Director</h2><p>Od. Ana Pérez<br>Odontóloga   U.N.C.\n  Matrícula 7012</p><ul><li>Docente</li><li>Máster</li></ul></section></body>';
  const section = extractPageStructure(page, pageUrl).sections[0];
  assert.equal(section.text, 'Director\nOd. Ana Pérez\nOdontóloga U.N.C. Matrícula 7012\nDocente\nMáster');
});

test('extractPageStructure does not classify a "card-footer" (or "newsletter") class as a landmark', () => {
  const page = `<body><section class="testimonials2"><div class="card"><p>Od. Ana</p>
    <div class="mbr-author card-footer"><img src="/ana.jpg"></div></div></section>
    <div class="newsletter"><p>Subscribe</p></div><div class="footer1"><p>© Acme</p></div></body>`;
  const structure = extractPageStructure(page, pageUrl);
  assert.deepEqual(structure.sections.map((s) => s.type), ['testimonials', 'footer', 'uncategorized']);
  assert.equal(structure.sections[0].images[0].url, 'https://example.com/ana.jpg');
});

test('extractPageStructure pairs table-cell images with a caption in the same cell or the cell below', () => {
  const page = `<body><table>
    <tr><td><img src="/a.jpg"><br>Vista al lago</td></tr></table>
    <table><tr><td></td><td><img src="/b.jpg" alt="click"></td></tr>
    <tr><td>x</td><td><span>Puñales</span><br>Variedad de encabados</td></tr>
  </table><table><tr><td><img src="/spacer.gif"></td><td>Long page copy</td></tr><tr><td>Footer</td></tr></table></body>`;
  const images = extractPageStructure(page, pageUrl).sections.flatMap((s) => s.images);
  assert.equal(images[0].caption, 'Vista al lago');
  assert.equal(images[1].caption, 'Puñales\nVariedad de encabados');
  assert.equal(images[1].alt, 'click');
  assert.equal('caption' in images[2], false);
});

test('extractPageStructure takes a figure image caption from its figcaption (metalurgicafridman productos)', () => {
  const page = `<body><section><figure><img src="/sm/1.jpg"><figcaption>Colada de Aleación de Bronce</figcaption></figure>
    <figure><img src="/sm/2.jpg"><img src="/sm/2b.jpg"><figcaption>Two photos</figcaption></figure></section></body>`;
  const images = extractPageStructure(page, pageUrl).sections.flatMap((s) => s.images);
  assert.equal(images[0].caption, 'Colada de Aleación de Bronce');
  assert.equal('caption' in images[1], false);
});

test('extractPageStructure makes each tab panel its own section labelled from the tab id, with script gallery images attached', () => {
  const tabsHtml = `<body><div id="show"></div>
    <ul class="idTabs"><li id="electricos"><a href="#t1"></a></li><li id="acusticos"><a href="#t2">Acústicos</a></li></ul>
    <div id="t1">Texto uno</div><div id="t2">Texto dos. Tel 54 261 5595620</div>
    <script>new fadeSlideShow({wrapperid:"show",imagearray:[["i/a.jpg"],["i/b.jpg"]]})</script></body>`;
  const structure = extractPageStructure(tabsHtml, 'http://example.com/p.html');
  const panels = structure.sections.filter((s) => ['Electricos', 'Acústicos'].includes(s.label));
  assert.deepEqual(panels.map((s) => s.text.split('.')[0]), ['Texto uno', 'Texto dos']);
  assert.deepEqual(panels[1].contacts.map((c) => c.value), ['542615595620']);
  const gallery = structure.sections.find((s) => s.images.length === 2);
  assert.deepEqual(gallery.images.map((i) => i.url), ['http://example.com/i/a.jpg', 'http://example.com/i/b.jpg']);
});

test('extractPageStructure reads a plain-text phone that starts with a bracket, so a dealer printed after it is not the first one', () => {
  const page = `<body><section><h2>Contacto</h2><p>Fabrica Tel: (+5411) 4000 0001</p><p>Ventas Tel. (011) 4000-0002</p><p>USA Tel: +1(215)555-0100</p></section></body>`;
  const contacts = extractPageStructure(page, pageUrl).sections.flatMap((s) => s.contacts);
  assert.deepEqual(contacts.map((c) => c.value), ['+541140000001', '01140000002', '+12155550100']);
});

test('extractPageStructure ignores keyword ids on headings and form fields so the section keeps its body text', () => {
  const page = `<body><main>
    <section aria-labelledby="about-heading"><h2 id="about-heading">Quienes somos</h2>
      <div><h3>Calidad</h3><p>Materiales seleccionados para cada obra</p></div>
      <div><h3>Servicio</h3><p>Atencion personalizada todo el año</p></div></section>
    <section aria-labelledby="contact-heading"><h2 id="contact-heading">Contacto</h2>
      <form><input id="contact-name" name="n"><textarea id="contact-message"></textarea></form>
      <p>Escribinos para pedir presupuesto sin cargo</p></section></main></body>`;
  const { sections } = extractPageStructure(page, pageUrl);
  const about = sections.find((s) => s.text.includes('Materiales seleccionados'));
  const contact = sections.find((s) => s.text.includes('presupuesto sin cargo'));
  assert.ok(about.text.includes('Atencion personalizada'));
  assert.notEqual(about, contact);
  const orphans = sections.filter((s) => s.type === 'uncategorized' && /Materiales|presupuesto/.test(s.text));
  assert.equal(orphans.length, 0);
});

test('extractPageStructure reads a <br> inside a heading as a line break (estancialaestela)', () => {
  const html = '<html><body><section><h1>Descubrí la<br>experiencia La Estela</h1><p>Un lodge patagónico frente al Lago Viedma, con vistas al Fitz Roy.</p></section></body></html>';
  const section = extractPageStructure(html, 'https://x.com/').sections.find((s) => s.headings.length);
  assert.equal(section.headings[0].text, 'Descubrí la\nexperiencia La Estela');
});

test('extractPageStructure claims page copy wrapped in the site <header> as its own section (emesrl.com.ar)', () => {
  const copy = 'Eme s.r.l. es una fundición de metales ferrosos y no ferrosos tales como bronce, aluminio, latón, cobre, aceros, fundición gris y nodular. También tenemos un sector de maquinado completo, granallado y armado de piezas para la industria de la región.';
  const page = (body) => `<body><div><header><div class="bg-1"><h1><a href="index.html"><img src="logo.png"></a></h1>
    <nav><ul class="menu"><li><a href="index.php">Home</a></li><li><a href="?seccion=empresa">Empresa</a></li></ul></nav></div>
    <div id="contenido"><div id="titulo">Empresa</div>${body}</div></header></div></body>`;
  const { sections } = extractPageStructure(page(`<p>${copy}</p>`), pageUrl);
  const content = sections.find((s) => s.type === 'section');
  assert.ok(content.text.startsWith('Empresa\nEme s.r.l.'));
  assert.ok(!sections.find((s) => s.type === 'header').text.includes('fundición'));
  const short = extractPageStructure(page('<p>Galeria de trabajos</p>'), pageUrl).sections;
  assert.equal(short.some((s) => s.type === 'section'), false);
});

test('extractPageStructure takes an image-map <area href="mailto:"> as a section contact (NetObjects banner)', () => {
  const page = `<body><table><tr><td><img src="home8.jpg" usemap="#m"><map name="m"><area href="./about.html"><area href="mailto:Info@Site.com"></map></td></tr></table></body>`;
  const structure = extractPageStructure(page, 'https://example.com/');
  assert.deepEqual(structure.sections.flatMap((s) => s.contacts), [{ type: 'mailto', value: 'info@site.com', label: 'info@site.com' }]);
});

test('extractPageStructure reads a pre-HTML5 menu (div.menu > ul.nav) as the nav when the page has no <nav>, never the language switcher', () => {
  const page = `<html><body>
    <div id="top"><ul class="nav"><li><a href="#">ESPAÑOL</a><ul class="sub"><li><a href="index.html">Español</a></li><li><a href="home.html">Ingles</a></li></ul></li></ul></div>
    <div id="header"><div class="menu"><ul class="nav">
      <li><a href="lodge.php">EL LODGE</a></li>
      <li><a href="esteros.php">ESTEROS</a></li>
      <li><a href="experiencias.html">EXPERIENCIAS</a><ul class="sub"><li><a href="canotaje.php">Canotaje</a></li><li><a href="cabalgatas.php">Cabalgatas</a></li></ul></li>
      <li><a href="fotos.php">Fotos</a></li>
    </ul></div></div>
    <div id="footer"><ul class="menu"><li><a href="a.php">A</a></li><li><a href="b.php">B</a></li><li><a href="c.php">C</a></li></ul></div>
  </body></html>`;
  const structure = extractPageStructure(page, 'http://example.com/');
  assert.deepEqual(structure.navTree.map((n) => n.text), ['EL LODGE', 'ESTEROS', 'EXPERIENCIAS', 'Fotos']);
  assert.deepEqual(structure.navTree[2].children.map((n) => n.text), ['Canotaje', 'Cabalgatas']);
});
