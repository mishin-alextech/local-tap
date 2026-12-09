const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const playwrightModule = process.env.PLAYWRIGHT_MODULE || 'playwright';
let playwright;
try {
  playwright = require(playwrightModule);
} catch (error) {
  const sharedModule = 'A:/projects/asvhh/.local/browser/node_modules/playwright';
  if (playwrightModule !== 'playwright' || error.code !== 'MODULE_NOT_FOUND' || !fs.existsSync(sharedModule)) throw error;
  playwright = require(sharedModule);
}

const { chromium } = playwright;
const appUrl = new URL(process.argv[2] || process.env.DAP_BROWSER_URL || 'http://127.0.0.1:8765/');
const fixtureFolder = process.env.DAP_INSERTION_FIXTURE;
const insertionJob = process.env.DAP_BROWSER_JOB;
const screenshot = process.env.DAP_BROWSER_SCREENSHOT;
const applicationModes = [
  ['Цепи', 'chains'], ['CDR', 'cdr'], ['Гидрофобность', 'hydrophobicity'], ['Заряд', 'charge'],
  ['PSH', 'psh'], ['PPC', 'ppc'], ['PNC', 'pnc'], ['SFvCSP', 'surface'], ['Качество модели', 'quality'],
];
const browserCandidates = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const executablePath = process.env.BROWSER_EXECUTABLE || browserCandidates.find(candidate => fs.existsSync(candidate));
const artifactTypes = {
  'fv.pdb': 'text/plain',
  'metrics.json': 'application/json',
  'residues.csv': 'text/csv',
};

async function openResults(context, url = appUrl) {
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  assert(response?.ok(), `App returned HTTP ${response?.status()}`);
  await page.locator('.viewer-wrap[data-state="ready"] canvas').first().waitFor({ timeout: 35_000 });
  assert.equal(await page.locator('.metric-card').count(), 5);
  return page;
}

async function chooseResidue(page, key) {
  const card = sequenceCard(page, key);
  await card.click();
  assert.equal(await card.getAttribute('aria-pressed'), 'true');
  await page.locator(`.viewer-wrap[data-selected-key="${key}"]`).waitFor();
  assert.match(await page.locator('.residue-identifier').innerText(), new RegExp(`^${key} ·`));
}

function sequenceCard(page, key) {
  return page.locator(`.sequence-card[data-residue-key="${key}"]`);
}

async function connectMolstarForTest(page) {
  await page.locator('.mol-viewer canvas').first().evaluate(canvas => {
    // Read the camera from Mol*'s React provider without exposing it in the application.
    for (let node = canvas; node; node = node.parentElement) {
      const fiberKey = Object.keys(node).find(key => key.startsWith('__reactFiber$'));
      for (let fiber = node[fiberKey]; fiber; fiber = fiber.return) {
        const candidates = [fiber.stateNode?.plugin, fiber.stateNode?.context,
          fiber.memoizedProps?.plugin, fiber.memoizedProps?.value];
        const plugin = candidates.find(candidate => candidate?.canvas3d?.camera && candidate.managers);
        if (plugin) {
          window.testMolstar = plugin;
          return;
        }
      }
    }
    throw new Error('Mol* viewer context was not found');
  });
}

async function cameraSnapshot(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForFunction(() => !window.testMolstar.canvas3d.camera.transition.inTransition);
  return page.evaluate(() => window.testMolstar.canvas3d.camera.getSnapshot());
}

async function verifyWrappedChains(page) {
  assert.equal(await page.locator('#residues, #sequence table, a[href="#residues"]').count(), 0);
  const layout = await page.locator('#sequence .sequence-strip').evaluateAll(strips => strips.map(strip => ({
    rows: new Set([...strip.querySelectorAll('button')].map(card => card.offsetTop)).size,
    horizontalOverflow: strip.scrollWidth > strip.clientWidth + 1,
    verticalOverflow: strip.scrollHeight > strip.clientHeight + 1,
  })));
  assert.equal(layout.length, 2, 'Expected one sequence per chain');
  assert(layout.every(chain => chain.rows > 1 && !chain.horizontalOverflow && !chain.verticalOverflow),
    `Both chains must wrap without a scroll container: ${JSON.stringify(layout)}`);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Page has horizontal overflow');
}

async function verifyTapCharts(page) {
  const charts = page.locator('#tap-charts');
  assert.deepEqual(await page.locator('.workspace > #sequence, .workspace > #tap-charts').evaluateAll(nodes => nodes.map(node => node.id)),
    ['sequence', 'tap-charts']);
  assert.deepEqual(await page.locator('.site-nav a[href="#sequence"], .site-nav a[href="#tap-charts"]').evaluateAll(nodes => nodes.map(node => node.hash)),
    ['#sequence', '#tap-charts']);
  const referenceResponse = await page.request.get(new URL('api/tap/reference/tap-web-heavy-v1', appUrl).href);
  assert(referenceResponse.ok(), 'The packaged Oxford TAP2 reference did not load');
  const reference = await referenceResponse.json();
  assert.equal(reference.n, 664);
  assert.equal(reference.models.length, reference.n);
  assert.equal(new Set(reference.models).size, reference.n);
  for (const [key, metric] of Object.entries(reference.metrics)) {
    assert.equal(metric.published.length, reference.n, key);
  }
  await charts.locator('.tap-sample-marker').first().waitFor();
  assert.equal(await charts.getByRole('link', { name: 'Архив моделей Run1' }).count(), 0);
  assert.equal(await charts.getByRole('link', { name: 'Публикация и исходные баллы Oxford TAP2' }).count(), 1);
  assert.match(await charts.locator('.panel-heading p').innerText(), /Oxford TAP2, CST Run1 \(2024\) · DAP · 4,0 Å/);
  assert.equal(await charts.getByRole('button', { name: 'DAP и Oxford TAP2' }).count(), 0);
  assert.equal(await charts.locator('#tap-agreement').count(), 0);
  const legend = await charts.locator('.tap-histogram-legend > span').allTextContents();
  assert.deepEqual(legend.map(label => label.trim()), [
    'Опубликовано Oxford TAP2', 'Пороги флагов TAP', 'Текущий результат',
  ]);
  const thresholdStyles = await charts.locator('.tap-plot .tap-red-marker, .tap-plot .tap-amber-marker').evaluateAll(nodes => nodes
    .map(node => [getComputedStyle(node).borderLeftStyle, getComputedStyle(node).borderLeftWidth]));
  assert(thresholdStyles.length && thresholdStyles.every(([style, width]) => style === 'dashed' && width === '3px'));
  const sampleColor = 'rgb(0, 132, 61)';
  assert.equal(await charts.locator('.tap-plot .tap-sample-marker').evaluate(node => getComputedStyle(node).borderLeftColor), sampleColor);
  assert.equal(await charts.locator('.tap-histogram-legend .tap-sample-marker').evaluate(node => getComputedStyle(node).borderTopColor), sampleColor);
  for (const key of ['Ltot', 'PSH', 'PPC', 'PNC', 'SFvCSP']) {
    await charts.getByRole('button', { name: key, exact: true }).click();
    const { low, high } = reference.metrics[key].flag_sides;
    const flagSides = Number(low) + Number(high);
    assert.equal(await charts.locator('.tap-plot .tap-red-marker').count(), flagSides, key);
    assert.equal(await charts.locator('.tap-plot .tap-amber-marker').count(), flagSides, key);
    assert.equal(await charts.locator('.tap-plot .tap-sample-marker').count(), 1, key);
    const intervals = await charts.locator('.tap-bin').evaluateAll(bins => bins.map(bin => bin.title));
    assert.equal(await charts.locator('.tap-plot .tap-local-bar').count(), 0, key);
    assert.equal(await charts.locator('.tap-plot .tap-published-bar').count(), intervals.length, key);
    const publishedTotal = intervals.reduce((total, title) => {
      const match = title.match(/^[^·]+ · Oxford TAP2 (\d+)$/);
      assert(match, `Unexpected histogram interval for ${key}: ${title}`);
      return total + Number(match[1]);
    }, 0);
    assert.equal(publishedTotal, reference.n, key);
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'TAP charts exceed viewport');
  console.log('Published Oxford TAP2 distributions, TAP flag cutoffs and sample values verified on 664 Run1 models.');
}

async function verifyModelQuality(page, pdb) {
  const lastColorTab = page.locator('#structure .mode-tabs button:not(.distance-toggle)').last();
  assert.equal(await lastColorTab.innerText(), 'Качество модели');
  const legend = page.locator('.model-quality-legend');
  const lower = page.getByRole('slider', { name: 'Нижний порог' });
  const upper = page.getByRole('slider', { name: 'Верхний порог' });
  const viewer = page.locator('.viewer-wrap[data-state="ready"][data-mode="quality"]');
  const canvas = viewer.locator('canvas').first();
  await legend.waitFor();
  assert.equal(await lower.inputValue(), '2');
  assert.equal(await upper.inputValue(), '4');
  assert.match(await lower.getAttribute('aria-valuetext') ?? '', /^2\s*Å$/);
  assert.match(await upper.getAttribute('aria-valuetext') ?? '', /^4\s*Å$/);
  for (const interval of [/≤\s*2\s*Å/, />\s*2\s*и\s*≤\s*4\s*Å/, />\s*4\s*Å/]) {
    assert.match(await legend.innerText(), interval);
  }

  await lower.press('End');
  assert.equal(await lower.inputValue(), '4', 'The lower threshold must stop at the upper threshold');
  await upper.press('ArrowLeft');
  assert.equal(await upper.inputValue(), '4', 'The sliders cannot cross');
  await lower.press('Home');
  await upper.press('Home');
  assert.equal(await lower.inputValue(), '0');
  assert.equal(await upper.inputValue(), '0', 'The upper threshold must stop at the lower threshold');
  assert.match(await legend.innerText(), />\s*0\s*Å/);
  await verifyCanvasColor(page, canvas, 'red');

  await upper.press('End');
  const maximum = await upper.getAttribute('max');
  assert.equal(await upper.inputValue(), maximum);
  assert.equal(await lower.inputValue(), '0');
  await verifyCanvasColor(page, canvas, 'yellow');

  await lower.press('End');
  assert.equal(await lower.inputValue(), maximum);
  assert.equal(await lower.getAttribute('aria-valuetext'), `${maximum} Å`);
  await verifyCanvasColor(page, canvas, 'green');

  await page.getByRole('button', { name: 'Цепи', exact: true }).click();
  await page.locator('.viewer-wrap[data-mode="chains"]').waitFor();
  await legend.waitFor({ state: 'hidden' });
  await lastColorTab.click();
  await viewer.waitFor();
  assert.equal(await lower.inputValue(), maximum);
  assert.equal(await upper.inputValue(), maximum);
  await chooseResidue(page, 'H:1');
  const atom = pdb.split(/\r?\n/).find(line => line.startsWith('ATOM  ') && line.slice(12, 16).trim() === 'CA'
    && line[21] === 'H' && line.slice(22, 27).trim() === '1');
  assert(atom, 'The example is missing H:1 Cα');
  const expected = Number(atom.slice(60, 66));
  assert(expected > 0, 'The example is missing a quality score for H:1');
  const displayed = (await page.locator('.model-error-value').innerText()).match(/([\d.,]+)\s*Å/);
  assert(displayed, 'The residue error must show its value in Å');
  assert.equal(Number(displayed[1].replace(',', '.')), expected);
}

async function verifyCanvasColor(page, canvas, color) {
  let counts;
  const deadline = Date.now() + 5000;
  do {
    const screenshot = await canvas.screenshot();
    counts = await page.evaluate(async png => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const decoded = document.createElement('canvas');
      decoded.width = img.width;
      decoded.height = img.height;
      const ctx = decoded.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, decoded.width, decoded.height);
      const pixels = { red: 0, green: 0, yellow: 0 };
      // Compare hue rather than individual RGB values because Mol* lights the cartoon.
      for (let offset = 0; offset < data.length; offset += 16) {
        const red = data[offset];
        const green = data[offset + 1];
        const blue = data[offset + 2];
        if (green > red + 18 && green > blue + 12) pixels.green++;
        else if (red > green * 1.5 && red > blue + 30) pixels.red++;
        else if (red > blue + 30 && green > blue + 22 && red >= green) pixels.yellow++;
      }
      return pixels;
    }, screenshot.toString('base64'));
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    if (counts[color] > 100 && counts[color] > total * 2 / 3) return;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  } while (Date.now() < deadline);
  assert.fail(`Expected the demo model to render ${color}; sampled ${JSON.stringify(counts)}`);
}

function minimumHeavyAtomDistance(pdb, left, right) {
  const atoms = { [left]: [], [right]: [] };
  for (const line of pdb.split(/\r?\n/)) {
    const chain = line[21];
    const residue = `${chain}:${line.slice(22, 27).trim()}`;
    const element = line.slice(76, 78).trim().toUpperCase();
    const group = atoms[residue] ?? atoms[chain];
    if (line.startsWith('ATOM  ') && group && element !== 'H' && element !== 'D') {
      group.push([Number(line.slice(30, 38)), Number(line.slice(38, 46)), Number(line.slice(46, 54))]);
    }
  }
  let squared = Infinity;
  for (const [hx, hy, hz] of atoms[left]) {
    for (const [lx, ly, lz] of atoms[right]) {
      squared = Math.min(squared, (hx - lx) ** 2 + (hy - ly) ** 2 + (hz - lz) ** 2);
    }
  }
  assert(Number.isFinite(squared), 'Each measurement endpoint must have heavy atoms');
  return Math.sqrt(squared);
}

async function pickMeasurementAtoms(page, count) {
  const canvas = page.locator('.viewer-wrap[data-measure="true"] canvas').first();
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert(box, 'The measurement canvas must be visible');
  const offsets = [[0, 0], [-0.05, 0.05], [0.05, 0.05], [-0.1, 0], [0.1, 0], [0, -0.1], [0, 0.1]];
  for (const [x, y] of offsets) {
    await page.mouse.click(box.x + box.width * (0.5 + x), box.y + box.height * (0.5 + y));
    const picked = page.locator(`.viewer-wrap[data-measure-picks="${count + 1}"]`);
    if (await picked.waitFor({ timeout: 650 }).then(() => true).catch(() => false)) count++;
    if (count === 2) return;
  }
  assert.fail('Mol* canvas did not complete a measurement');
}

async function verifyDistance(page, pdb) {
  const toggle = page.getByRole('button', { name: 'Расстояние', exact: true });
  await toggle.click();
  const viewer = page.locator('.viewer-wrap[data-measure="true"]');
  await viewer.waitFor();
  const method = page.getByLabel('Способ измерения');
  const line = page.locator('[data-measure-line="ready"]');
  const value = page.locator('[data-distance-value]');
  await method.selectOption('chains');
  await line.waitFor();
  const expected = minimumHeavyAtomDistance(pdb, 'H', 'L');
  const actual = Number(await value.getAttribute('data-distance-value'));
  assert(Math.abs(actual - expected) < 0.001, `H/L minimum ${actual} differs from PDB distance ${expected}`);

  await method.selectOption('atoms');
  await pickMeasurementAtoms(page, 0);
  await line.waitFor();
  assert(Number(await value.getAttribute('data-distance-value')) > 0);
  await page.getByRole('button', { name: 'Сбросить измерение', exact: true }).click();
  await page.locator('.viewer-wrap[data-measure-picks="0"]').waitFor();
  assert.equal(await value.count(), 0);
  await toggle.click();
  await viewer.waitFor({ state: 'detached' });
  console.log(`Mol* atom picking, measurement reset, and H/L minimum (${actual.toFixed(3)} Å) passed.`);
}

async function verifySequenceDistance(page, pdb) {
  const sequence = page.locator('#sequence');
  const summary = sequence.locator('.sequence-measurement');
  const line = page.locator('[data-measure-line="ready"]');
  const first = 'H:116';
  const second = 'L:68';
  await chooseResidue(page, first);
  await sequence.getByRole('button', { name: `Измерить от ${first}`, exact: true }).click();
  await page.locator('.viewer-wrap[data-measure="true"][data-measure-picks="1"]').waitFor();
  assert.equal(await page.getByLabel('Способ измерения').inputValue(), 'residues');
  await summary.getByText(first, { exact: true }).waitFor();
  await sequenceCard(page, second).click();
  await line.waitFor();
  await summary.getByText('4,25 Å', { exact: true }).waitFor();
  assert.match(await summary.innerText(), /H:116 и L:68/);
  const measured = Number(await page.locator('[data-distance-value]').getAttribute('data-distance-value'));
  const expected = minimumHeavyAtomDistance(pdb, first, second);
  assert(Math.abs(measured - expected) < 0.001, `Sequence measurement ${measured} differs from ${expected}`);
  for (const key of [first, second]) assert.equal(await sequenceCard(page, key).getAttribute('aria-pressed'), 'true');

  await sequenceCard(page, 'H:69').click();
  await page.locator('.viewer-wrap[data-measure-picks="1"]').waitFor();
  await pickMeasurementAtoms(page, 1);
  await line.waitFor();
  assert.match(await summary.innerText(), /H:69 и [HL]:\d+/);
  await sequence.getByRole('button', { name: 'Завершить измерение', exact: true }).click();
  await summary.waitFor({ state: 'detached' });
  assert.equal(await sequenceCard(page, first).getAttribute('aria-pressed'), 'true');
  console.log(`Sequence and mixed sequence/canvas picks passed (PNC pair ${measured.toFixed(3)} Å).`);
}

async function clickCanvasResidue(page) {
  const canvas = page.locator('.mol-viewer canvas').first();
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert(box && box.width >= 200 && box.height >= 200, 'Mol* canvas is not visible at the expected size');
  const offsets = [[0, 0], [-0.05, 0], [0.05, 0], [0, -0.05], [0, 0.05], [-0.1, -0.1], [0.1, -0.1], [-0.1, 0.1], [0.1, 0.1]];
  const previous = await page.locator('.viewer-wrap').getAttribute('data-selected-key');
  const selected = page.locator(`.viewer-wrap[data-selected-key]:not([data-selected-key=""]):not([data-selected-key="${previous}"])`);
  for (const [offsetX, offsetY] of offsets) {
    await page.mouse.click(box.x + box.width * (0.5 + offsetX), box.y + box.height * (0.5 + offsetY));
    if (await selected.waitFor({ timeout: 350 }).then(() => true).catch(() => false)) {
      const key = await selected.getAttribute('data-selected-key');
      assert.equal(await sequenceCard(page, key).getAttribute('aria-pressed'), 'true');
      return key;
    }
  }
  assert.fail('No visible residue could be selected in the Mol* canvas');
}

async function verifySelectionPreservesCamera(page) {
  await connectMolstarForTest(page);
  const canvas = page.locator('.mol-viewer canvas').first();
  await canvas.hover({ position: { x: 80, y: 60 } });
  const initial = await cameraSnapshot(page);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(position => window.testMolstar.canvas3d.camera.state.position
    .some((value, index) => value !== position[index]), initial.position);
  const zoomed = await cameraSnapshot(page);
  await chooseResidue(page, 'H:112');
  assert.deepEqual(await cameraSnapshot(page), zoomed, 'Selecting a residue in the sequence moved or clipped the camera');
  const clicked = await clickCanvasResidue(page);
  assert.deepEqual(await cameraSnapshot(page), zoomed, 'Picking a residue on the canvas moved or clipped the camera');
  console.log('Wheel zoom and camera preservation during sequence/canvas selection passed.');
  return clicked;
}

async function clickFocusedInsertion(page) {
  await page.locator('#structure .mode-tabs').getByRole('button', { name: 'Заряд', exact: true }).click();
  await page.locator('.viewer-wrap[data-mode="charge"]').waitFor();
  await page.locator('#sequence input[type="checkbox"]').check();
  const canvas = page.locator('.mol-viewer canvas').first();
  await canvas.scrollIntoViewIfNeeded();
  await connectMolstarForTest(page);
  await page.evaluate(() => {
    const { managers } = window.testMolstar;
    const selected = [...managers.structure.selection.entries.values()]
      .map(entry => entry.selection).find(loci => loci.elements.length);
    if (!selected) throw new Error('The inserted residue was not selected in Mol*');
    managers.camera.focusLoci(selected, { minRadius: 10, extraRadius: 4, durationMs: 0 });
  });
  const focused = await cameraSnapshot(page);
  const box = await canvas.boundingBox();
  assert(box, 'Mol* canvas is not visible');
  const point = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.click(...point);
  await page.locator('.sequence-card[data-residue-key="H:112A"][aria-pressed="false"]').waitFor({ state: 'attached' });
  await page.mouse.click(...point);
  await page.locator('.sequence-card[data-residue-key="H:112A"][aria-pressed="true"]').waitFor({ state: 'attached' });
  await page.locator('.viewer-wrap[data-selected-key="H:112A"]').waitFor();
  assert.match(await page.locator('.residue-identifier').innerText(), /^H:112A ·/);
  assert.deepEqual(await cameraSnapshot(page), focused, 'Picking the inserted residue moved or clipped the camera');
}

async function run() {
  assert(!(fixtureFolder && insertionJob), 'Use either DAP_INSERTION_FIXTURE or DAP_BROWSER_JOB');
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const external = [];
  const requests = [];
  let insertionFixture = false;
  let pdbWithoutProvenance;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1040 }, serviceWorkers: 'block' });
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== appUrl.origin) {
        external.push(url.href);
        return route.abort('blockedbyclient');
      }
      requests.push({ method: request.method(), path: url.pathname });
      const name = url.pathname.split('/').at(-1);
      if (pdbWithoutProvenance && url.pathname.includes('/api/example/')) {
        if (name === 'fv.pdb') return route.fulfill({ body: pdbWithoutProvenance, contentType: artifactTypes[name] });
        if (name === 'metrics.json') {
          const response = await route.fetch();
          const report = await response.json();
          return route.fulfill({ json: { ...report, structure: { builder: 'imported coordinates' } } });
        }
      }
      if (insertionFixture && url.pathname.includes('/api/example/') && Object.hasOwn(artifactTypes, name)) {
        return route.fulfill({ path: path.join(fixtureFolder, name), contentType: artifactTypes[name] });
      }
      return route.continue();
    });
    await context.routeWebSocket('**/*', socket => {
      const socketUrl = new URL(socket.url());
      if (socketUrl.host === appUrl.host) return socket.connectToServer();
      external.push(socketUrl.href);
      return socket.close();
    });

    const page = await openResults(context);
    assert.equal(await page.title(), 'local TAP');
    assert.equal(await page.locator('.brand strong').innerText(), 'local TAP');
    assert.equal(await page.locator('.workspace-tag').innerText(), 'Локальный TAP анализ антител');
    assert.equal(await page.getByText('Локальный референс', { exact: false }).count(), 0);
    assert.equal(await page.getByText('tap-web-heavy-v1', { exact: false }).count(), 0);
    await verifyWrappedChains(page);
    for (const [key, region] of [['H:26', 'FR1'], ['H:39', 'FR2'], ['H:104', 'FR3'], ['H:118', 'FR4']]) {
      await chooseResidue(page, key);
      assert.equal(await page.locator('.residue-identifier').innerText(), `${key} · ${region}`);
    }
    await page.getByRole('button', { name: 'Новый расчёт' }).click();
    assert.equal(await page.locator('form [name="profile"]').count(), 0);
    await page.getByRole('button', { name: 'Свернуть форму' }).click();
    const tabs = page.locator('#structure .mode-tabs');
    const pdbCount = () => requests.filter(request => request.path.endsWith('/fv.pdb')).length;
    const initialPdbCount = pdbCount();
    assert(initialPdbCount > 0, 'No PDB request reached the local example endpoint');
    for (const [label, mode] of applicationModes) {
      await tabs.getByRole('button', { name: label, exact: true }).click();
      await page.locator(`.viewer-wrap[data-state="ready"][data-mode="${mode}"]`).waitFor();
      assert.equal(await tabs.getByRole('button', { name: label, exact: true }).getAttribute('aria-pressed'), 'true');
    }
    const pdb = await page.request.get(new URL('api/example/fv.pdb', appUrl).href);
    assert(pdb.ok());
    const coordinates = await pdb.text();
    await verifyModelQuality(page, coordinates);
    await tabs.getByRole('button', { name: 'SFvCSP', exact: true }).click();
    await verifyDistance(page, coordinates);
    await verifySequenceDistance(page, coordinates);
    assert.equal(pdbCount(), initialPdbCount, 'Changing color mode reloaded PDB');
    assert(!requests.some(request => request.method === 'POST' && request.path.endsWith('/api/jobs')), 'Viewing the example or changing its color submitted a job');
    await chooseResidue(page, 'H:112');
    await page.getByRole('button', { name: 'Сбросить вид', exact: true }).click();
    await page.locator('.viewer-wrap[data-selected-key=""]').waitFor();
    const clicked = await verifySelectionPreservesCamera(page);
    if (screenshot) {
      fs.mkdirSync(path.dirname(screenshot), { recursive: true });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: screenshot, fullPage: false });
    }
    await page.setViewportSize({ width: 390, height: 820 });
    await tabs.getByRole('button', { name: 'Качество модели', exact: true }).click();
    await page.locator('.model-quality-legend').waitFor();
    await verifyWrappedChains(page);
    await verifyTapCharts(page);
    await page.close();
    console.log(`Nine offline Mol* color modes, model error thresholds and canvas colors, wrapping sequences, and sequence/canvas selection passed (canvas selected ${clicked}).`);

    pdbWithoutProvenance = coordinates.split(/\r?\n/)
      .filter(line => !/^REMARK\s+ANTIBODY STRUCTURE MODELLED USING ABODYBUILDER2\s*$/i.test(line)).join('\n');
    assert.notEqual(pdbWithoutProvenance, coordinates, 'Expected the example to carry explicit model provenance');
    const imported = await openResults(context);
    const quality = imported.locator('#structure .mode-tabs').getByRole('button', { name: 'Качество модели', exact: true });
    assert.equal(await quality.isDisabled(), true, 'Generic PDB B-factors must not enable the prediction error mode');
    assert(await quality.getAttribute('title'), 'Explain why the quality mode is unavailable');
    await chooseResidue(imported, 'H:1');
    assert.equal(await imported.locator('.model-error-value').count(), 0, 'Generic PDB emitted a prediction error');
    await imported.close();
    pdbWithoutProvenance = undefined;
    console.log('Imported B-factors without provenance did not enable model quality.');

    if (insertionJob || fixtureFolder) {
      insertionFixture = Boolean(fixtureFolder);
      const insertionUrl = new URL(appUrl);
      if (insertionJob) insertionUrl.searchParams.set('job', insertionJob);
      const insertionPage = await openResults(context, insertionUrl);
      if (fixtureFolder) {
        const report = JSON.parse(fs.readFileSync(path.join(fixtureFolder, 'metrics.json'), 'utf8'));
        if (report.profile !== 'tap-web-heavy-v1' || report.vicinity_A !== 4.0) {
          const charts = insertionPage.locator('#tap-charts');
          await charts.locator('.tap-chart-note').waitFor();
          assert.equal(await charts.locator('.tap-plot .tap-sample-marker').count(), 0);
          assert.equal(await charts.locator('.tap-plot .tap-red-marker').count(), 2);
          console.log('An archived profile loads its result and the current cutoffs without plotting a sample marker.');
        }
      }
      const jobPdb = insertionJob ? `api/jobs/${encodeURIComponent(insertionJob)}/files/fv.pdb` : '';
      if (jobPdb) {
        await insertionPage.locator(`a[href="${jobPdb}"]`).waitFor();
        await insertionPage.locator('.viewer-wrap[data-state="ready"]').waitFor();
      }
      await chooseResidue(insertionPage, 'H:112');
      await chooseResidue(insertionPage, 'H:112A');
      assert.equal(await sequenceCard(insertionPage, 'H:112').getAttribute('aria-pressed'), 'false');
      if (jobPdb) {
        assert(requests.some(request => request.path.endsWith(`/${jobPdb}`)), 'The PDB was not loaded from the saved job');
        await clickFocusedInsertion(insertionPage);
      }
      await insertionPage.close();
      console.log(`H:112 and H:112A selected separately in Mol*.${jobPdb ? ' Canvas click synchronized H:112A with the sequence.' : ''}`);
    } else {
      console.log('H:112A scenario skipped: set DAP_BROWSER_JOB to a completed job ID or DAP_INSERTION_FIXTURE to a prepared artifact directory.');
    }
    assert.deepEqual(external, [], 'The app attempted external network requests');
    await context.close();
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
