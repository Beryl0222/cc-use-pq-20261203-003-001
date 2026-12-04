import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,writeFile as writeText} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {CrossRegionBook, createBookFromSpec} from '../src/cross/book.js';
import {readCrossSpec} from '../src/cross/contract.js';
import {backpropagate, backpropagateFromStations} from '../src/cross/adjoint.js';
import {saveCross, readCross, replayCrossFile} from '../src/cross/artifact.js';
import {crossDemoDocument, eastLaterDriver, demoStationGradientRequest} from '../src/cross/demo.js';
import {canonical, writeFile as writeDocument} from '../src/storage/files.js';
import {close} from './support.js';

const exec = promisify(execFile);

/** 最简一对接边：西坡单步 [0,1]，东坡两步 [0,.4)/[.4,1)，共享竖边 x=2。 */
function simpleBook(memory = 64 * 1024 ** 2) {
  const book = new CrossRegionBook({memory});
  book.registerDriver('west', {id: 'west', grid: {x: [0, 1, 2], y: [0, 1]},
    clock: {origin: 0, durations: [1]}});
  book.registerDriver('east', {id: 'east', grid: {x: [2, 3, 4], y: [0, 1]},
    clock: {origin: 0, durations: [0.4, 0.6]}});
  book.registerLink({key: 'L1', from: 'west', to: 'east',
    contact: {axis: 'y', at: 2, from: 0, to: 1}, time: [0, 1], maxEdges: 1000});
  return book;
}

test('边界出流按接收网格实际覆盖与不一致时钟对齐，三相态分账且同窗多笔合并', () => {
  const book = simpleBook();
  book.ingestDispatch({id: 'd1', link: 'L1', step: 0, items: [{cell: 1, mass: [3, 2, 1]}]});
  // 第二笔到达区间只落在接收窗 0，证明同一接收窗可含多笔交割。
  book.ingestDispatch({id: 'd2', link: 'L1', interval: [0, 0.4], arrival: [0, 0.4],
    items: [{cell: 1, mass: [1, 1, 0]}]});
  const [settlement] = book.settle();
  assert.equal(settlement!.id, 'ST-0001');
  assert.equal(settlement!.rows.length, 3); // d1 两窗两行，d2 仅窗 0 一行

  const system = book.systemLedger();
  assert.equal(system.valid, true);
  close(system.dispatched, 8);
  close(system.delivered, 8);
  close(system.staged, 0);

  const row = book.ledger()[0]!;
  assert.equal(row.link, 'L1');
  close(row.phases.rain.dispatched, 4);
  close(row.phases.rain.delivered, 4);
  close(row.phases.wetSnow.dispatched, 3);
  close(row.phases.wetSnow.delivered, 3);
  close(row.phases.ice.dispatched, 1);
  close(row.phases.ice.delivered, 1);

  // 接收域持有账只含确认行，且按格按相态。
  const credits = book.receiverCredits('east');
  close(credits[0]!, 4);   // cell0 rain: d1 3 + d2 1
  close(credits[1]!, 3);   // wetSnow: 2 + 1
  close(credits[2]!, 1);   // ice
  assert.deepEqual([...credits.subarray(3)], [0, 0, 0]); // cell1 无覆盖

  const received = book.receivedRows('ST-0001');
  assert.deepEqual(received.map(r => [r.window, r.cell]),
    [[0, 0], [1, 0], [0, 0]]);
  const byWindow0 = received.filter(r => r.window === 0)
    .reduce((acc, r) => acc.map((v, p) => v + r.mass[p]!), [0, 0, 0]);
  close(byWindow0[0]!, 2.2); // d1 的 40% = 1.2 + d2 全量 1
  close(byWindow0[1]!, 1.8);
  close(byWindow0[2]!, 0.4);

  const periods = book.periods('ST-0001');
  assert.equal(periods.length, 3);
  const p0 = periods.find(p => p.dispatch === 'd1' && p.window === 0)!;
  close(p0.overlap, 0.4);
  close(p0.timeFraction, 0.4);
  assert.deepEqual(p0.windowInterval, [0, 0.4]);
});

test('重复办理同一交接幂等：不追加事件、不改两边守恒账', () => {
  const book = simpleBook();
  const input = {id: 'd1', link: 'L1', step: 0, items: [{cell: 1, mass: [3, 2, 1]}]};
  const first = book.ingestDispatch(input);
  assert.equal(first.duplicate, false);
  const ledgerBefore = canonical(book.ledger());
  const second = book.ingestDispatch({...input, items: [{cell: 1, mass: [3, 2, 1]}]});
  assert.equal(second.duplicate, true);
  assert.equal(second.dispatch.digest, first.dispatch.digest);
  assert.equal(book.allDispatches().length, 1);
  assert.equal(canonical(book.ledger()), ledgerBefore);
  book.settle();
  const ledgerSettled = canonical(book.ledger());
  assert.throws(() => book.settle({dispatchIds: ['d1']}), /均已办理交割/);
  assert.equal(canonical(book.ledger()), ledgerSettled);
  assert.ok(book.systemLedger().valid);
  // 快照-恢复后账目一致且可重算。
  const restored = CrossRegionBook.fromArtifact(book.snapshot());
  assert.deepEqual(restored.ledger().map(r => [r.dispatched, r.delivered, r.pending]),
    book.ledger().map(r => [r.dispatched, r.delivered, r.pending]));
  assert.ok(restored.replay().consistent);
});

test('接收侧实际覆盖不足时余量进入待核，不计入持有也不核销出全区', () => {
  // 东坡网格只覆盖接触边的下半段 [0,0.5]。
  const book = new CrossRegionBook();
  book.registerDriver('west', {id: 'west', grid: {x: [0, 1, 2], y: [0, 1]}, clock: {durations: [1]}});
  book.registerDriver('east', {id: 'east', grid: {x: [2, 3], y: [0, 0.5]}, clock: {durations: [1]}});
  book.registerLink({key: 'L1', from: 'west', to: 'east',
    contact: {axis: 'y', at: 2, from: 0, to: 1}, time: [0, 1]});
  book.ingestDispatch({id: 'd-gap', link: 'L1', step: 0, items: [{cell: 1, mass: [2, 1, 1]}]});
  book.settle();
  const staged = book.staged();
  assert.equal(staged.length, 1);
  assert.equal(staged[0]!.reason, 'receiver-coverage');
  close(staged[0]!.fraction, 0.5);
  assert.deepEqual(staged[0]!.mass.map(v => Number(v.toFixed(12))), [1, 0.5, 0.5]);
  const credits = book.receiverCredits('east');
  close(credits[0]!, 1);
  close(credits[1]!, 0.5);
  close(credits[2]!, 0.5);
  const ledger = book.ledger()[0]!;
  close(ledger.dispatched, 4);
  close(ledger.delivered, 2);
  close(ledger.pending, 2);
  assert.ok(ledger.valid);
  assert.equal(book.systemLedger().staged, 2);
  // 暂存台账仍能查到这笔边界质量的完整处置。
  const staging = book.staging()[0]!;
  close(staging.phases.rain.dispatched, 2);
  close(staging.phases.rain.delivered, 1);
  close(staging.phases.rain.pending, 1);
});

test('调用方允许覆盖范围裁剪接触段，裁剪部分标记 outside-coverage', () => {
  const book = new CrossRegionBook();
  book.registerDriver('west', {id: 'west', grid: {x: [0, 1, 2], y: [0, 1]}, clock: {durations: [1]}});
  book.registerDriver('east', {id: 'east', grid: {x: [2, 3], y: [0, 1]}, clock: {durations: [1]}});
  book.registerLink({key: 'L1', from: 'west', to: 'east',
    contact: {axis: 'y', at: 2, from: 0, to: 1}, time: [0, 1], coverage: [0, 0.5]});
  book.ingestDispatch({id: 'd-cov', link: 'L1', step: 0, items: [{cell: 1, mass: [4, 0, 0]}]});
  book.settle();
  const reasons = book.staged().map(r => r.reason);
  assert.deepEqual(reasons, ['outside-coverage']);
  close(book.staged()[0]!.fraction, 0.5);
  close(book.receiverCredits('east')[0]!, 2);
  assert.ok(book.ledger()[0]!.valid);
});

test('到达时段没有接收窗证据时整笔在途，梯度转置为零', () => {
  const book = new CrossRegionBook();
  book.registerDriver('west', {id: 'west', grid: {x: [0, 1, 2], y: [0, 1]}, clock: {durations: [1]}});
  book.registerDriver('east', {id: 'east', grid: {x: [2, 3, 4], y: [0, 1]},
    clock: {origin: 0, durations: [0.2]}}); // 接收时钟只覆盖 [0,0.2)
  book.registerLink({key: 'L1', from: 'west', to: 'east',
    contact: {axis: 'y', at: 2, from: 0, to: 1}, time: [0, 1]});
  book.ingestDispatch({id: 'd-late', link: 'L1', interval: [0.5, 1], arrival: [0.5, 1],
    items: [{cell: 1, mass: [1, 1, 1]}]});
  const [s] = book.settle();
  assert.equal(s!.rows.length, 0);
  assert.deepEqual(book.staged().map(r => r.reason), ['no-receiver-window']);
  const g = new Float64Array(book.driver('east').mesh.size * 1 * 3).fill(2);
  const grad = backpropagate(book, s!.id, g);
  assert.deepEqual([...grad.byDispatch['d-late']!], [0, 0, 0]);
  assert.equal(grad.forwardDot, 0);
  assert.equal(grad.pullbackDot, 0);
});

test('反向回流是另一笔独立迁移，双向账各自守恒且不互相冲销', () => {
  const spec = readCrossSpec(crossDemoDocument());
  const book = createBookFromSpec(spec);
  const ledgers = Object.fromEntries(book.ledger().map(r => [r.link, r]));
  assert.ok(ledgers['pass-we']!.valid && ledgers['pass-ew']!.valid);
  // 西→东：24 出流，16 确认，8 待核（we-002 迟到）。
  close(ledgers['pass-we']!.dispatched, 24);
  close(ledgers['pass-we']!.delivered, 16);
  close(ledgers['pass-we']!.pending, 8);
  // 东→西回流 ew-001 全部对齐，是独立批次 ST-0002。
  close(ledgers['pass-ew']!.dispatched, 4);
  close(ledgers['pass-ew']!.delivered, 4);
  close(ledgers['pass-ew']!.pending, 0);
  const reverse = book.settlement('ST-0002');
  assert.deepEqual(reverse.dispatchIds, ['ew-001']);
  close(reverse.totals.delivered[0]!, 2);
  close(reverse.totals.delivered[1]!, 2);
  // 重复摄入回流不改变账。
  const dup = book.ingestDispatch({id: 'ew-001', link: 'pass-ew', step: 1,
    items: [{cell: 3, mass: [2, 2, 0]}]});
  assert.equal(dup.duplicate, true);
  close(book.ledger().find(r => r.link === 'pass-ew')!.delivered, 4);
  assert.ok(book.systemLedger().valid);
});

test('迟到的新网格驱动下历史交割按当时输入可复算，并可按新驱动重算生效', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cross-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const artifact = join(dir, 'cross.json');
  const book = createBookFromSpec(readCrossSpec(crossDemoDocument()));
  const oldWe = book.settlement('ST-0001');
  // 旧批次中 we-002 仅 20% 确认（2 单位），8 单位待核。
  close(oldWe.dispatchTotals['we-002']!.delivered.reduce((a, b) => a + b, 0), 2);
  assert.equal(book.replay().consistent, true);
  const digest = await saveCross(artifact, book);
  assert.equal(digest.length, 64);

  // 恢复后三类查询齐备，且制品重算一致。
  const loaded = await readCross(artifact);
  assert.equal(loaded.digest, digest);
  assert.ok(loaded.book.ledger().every(r => r.valid));
  assert.ok(loaded.book.staging().some(d => d.dispatch === 'we-002'));
  assert.ok(loaded.book.periods('ST-0001').length > 0);
  assert.ok(loaded.book.staged().some(r => r.dispatch === 'we-002' && r.reason === 'no-receiver-window'));
  const replay = await replayCrossFile(artifact);
  assert.ok(replay.consistent, JSON.stringify(replay.differences));

  // 接收侧晚到新版网格驱动（更细 y 划分 + 四等分时窗）。
  const rev = book.registerDriver('east', eastLaterDriver());
  assert.equal(rev.revision, 'east#r2');
  const [newBatch] = book.realignDomain('east');
  assert.ok(newBatch!.id !== 'ST-0001');
  assert.equal(newBatch!.driverTo, 'east#r2');
  // 新驱动下 we-002 确认 80%（仅 20% 因超出允许交换时间待核）。
  const newWe002 = newBatch!.dispatchTotals['we-002']!;
  close(newWe002.delivered.reduce((a, b) => a + b, 0), 8);
  close(newWe002.pending.reduce((a, b) => a + b, 0), 2);
  const activeWe = book.ledger().find(r => r.link === 'pass-we')!;
  close(activeWe.delivered, 22); // we-001 全 14 + we-002 确认 8
  close(activeWe.pending, 2);
  assert.ok(activeWe.valid);
  // 历史批次原样保留且仍能按当时驱动复算。
  assert.equal(book.settlement('ST-0001').driverTo, 'east#r1');
  assert.equal(book.settlement('ST-0001').dispatchTotals['we-002']!.pending.reduce((a, b) => a + b, 0), 8);
  assert.ok(book.replay().consistent, JSON.stringify(book.replay().differences));

  // 新状态再次封存-恢复，恢复体包含全部版本与生效指针。
  const artifact2 = join(dir, 'cross-v2.json');
  await saveCross(artifact2, book);
  const reloaded2 = await readCross(artifact2);
  assert.equal(reloaded2.book.allSettlements().length, 3);
  assert.ok(reloaded2.book.replay().consistent);
  close(reloaded2.book.ledger().find(r => r.link === 'pass-we')!.delivered, 22);
  assert.ok(reloaded2.book.staged().some(r => r.dispatch === 'we-002' && r.reason === 'outside-time'));
});

test('接收站点误差沿实际收下的相态与时段回传，内积恒等式精确成立', () => {
  const book = createBookFromSpec(readCrossSpec(crossDemoDocument()));
  const request = demoStationGradientRequest();
  const grad = backpropagateFromStations(book, 'ST-0001', 'east', request);
  assert.ok(grad.innerProductError < 1e-12, String(grad.innerProductError));
  // 手算：站点足迹系数 1/7、1、1/4，乘子 1.25，相态灵敏度 [1,.4,0]，
  // 经 ST-0001 的空间×时间行权转回。
  close(grad.byDispatch['we-001']![0]!, 0.5, 1e-12);
  close(grad.byDispatch['we-001']![1]!, 0.2, 1e-12);
  close(grad.byDispatch['we-001']![2]!, 0, 1e-12);
  close(grad.byDispatch['we-002']![0]!, 0.175, 1e-12);
  close(grad.byDispatch['we-002']![1]!, 0.07, 1e-12);
  close(grad.byDispatch['we-002']![2]!, 0, 1e-12);
  close(grad.forwardDot, 6.36, 1e-10);
  close(grad.pullbackDot, 6.36, 1e-10);
});

test('稠密接收梯度的转置与独立枚举一致，有限差分等于回传梯度', () => {
  const book = simpleBook();
  book.ingestDispatch({id: 'd1', link: 'L1', step: 0, items: [{cell: 1, mass: [3, 2, 1]}]});
  const [s] = book.settle();
  const cells = 2, windows = 2;
  const G = Float64Array.from({length: cells * windows * 3}, (_, i) => 0.37 * (i + 1) + 0.5);
  const grad = backpropagate(book, s!.id, G);
  assert.ok(grad.innerProductError < 1e-12);
  // 独立枚举 d1 雨相态的回传值。
  let expected = 0;
  for (let r = 0; r < s!.table.length; r++) {
    if (s!.table.item[r] !== 0) continue;
    const base = (s!.table.window[r] * cells + s!.table.cell[r]) * 3;
    expected += s!.table.weight[r] * G[base]!; // phase 0
  }
  close(grad.byDispatch['d1']![0]!, expected, 1e-14);
  // 有限差分：目标 J 对 d1 雨质量的导数。
  const item = book.dispatch('d1').items[0]!;
  const epsilon = 1e-6;
  const objective = (mass: number) => {
    let j = 0;
    for (let r = 0; r < s!.table.length; r++) {
      if (s!.table.item[r] !== item.seq) continue;
      const base = (s!.table.window[r] * cells + s!.table.cell[r]) * 3;
      j += s!.table.weight[r] * mass * G[base]!;
    }
    return j;
  };
  const finite = (objective(item.mass[0]! + epsilon) - objective(item.mass[0]! - epsilon)) / (2 * epsilon);
  close(finite, grad.byDispatch['d1']![0]!, 1e-9);
});

test('数值内存预算被遵守：超预算的对齐在分配前拒绝', () => {
  const book = new CrossRegionBook({memory: 1024});
  book.registerDriver('west', {id: 'west', grid: {x: [0, 1, 2], y: [0, 1]}, clock: {durations: [1]}});
  // 东坡 10×10 网格，接触段只取 y∈[0,1] 的一条边，仍产生 10 个空间项与大工作场。
  const ys = Array.from({length: 11}, (_, i) => i / 10);
  book.registerDriver('east', {id: 'east', grid: {x: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], y: ys},
    clock: {durations: [1]}});
  book.registerLink({key: 'L1', from: 'west', to: 'east',
    contact: {axis: 'y', at: 2, from: 0, to: 1}, time: [0, 1], maxEdges: 100000});
  book.ingestDispatch({id: 'd-big', link: 'L1', step: 0, items: [{cell: 1, mass: [1, 1, 1]}]});
  assert.throws(() => book.settle(), /预算/);
  assert.equal(book.allSettlements().length, 0);
  // 同一规程在充足预算下可算且守恒。
  const ok = createBookFromSpec({
    memory: 64 * 1024 ** 2,
    domains: [
      {id: 'west', mesh: book.driver('west').mesh, clock: book.driver('west').clock},
      {id: 'east', mesh: book.driver('east').mesh, clock: book.driver('east').clock},
    ],
    links: [book.getLink('L1')],
    dispatches: [{id: 'd-big2', link: 'L1', step: 0, items: [{cell: 1, mass: [1, 1, 1]}]}],
  });
  assert.ok(ok.systemLedger().valid);
  assert.ok(ok.budgetReport().peak <= 64 * 1024 ** 2);
});

test('规程校验拒绝未知边、重复编号和无交集覆盖', () => {
  const base = {
    memory: 1024 * 1024,
    domains: [
      {id: 'a', grid: {x: [0, 1], y: [0, 1]}, clock: {durations: [1]}},
      {id: 'b', grid: {x: [1, 2], y: [0, 1]}, clock: {durations: [1]}},
    ],
    links: [{key: 'e1', from: 'a', to: 'b', contact: {axis: 'y', at: 1, from: 0, to: 1}, time: [0, 1]}],
    dispatches: [],
  };
  assert.throws(() => readCrossSpec({...base, dispatches: [{id: 'x', link: 'nope', items: []}]}), /未登记的边/);
  assert.throws(() => readCrossSpec({...base, links: [...base.links, {...base.links[0]!, key: 'e1'}]}), /编号重复/);
  assert.throws(() => readCrossSpec({...base, links: [{...base.links[0]!, coverage: [5, 6]}]}), /没有交集/);
  assert.throws(() => readCrossSpec({...base, dispatches: [
    {id: 'd1', link: 'e1', interval: [1, 0], items: [{cell: 0, mass: [1, 0, 0]}]}]}), /正长度/);
});

test('真实命令行支持演示规程、交接封存、重放与误差回传', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'winter-cross-cli-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const cli = (...args: string[]) => exec(process.execPath, ['dist/src/cli.js', ...args], {cwd: '/workspace'});
  const specPath = join(dir, 'demo.json');
  const artPath = join(dir, 'cross.json');
  const gradPath = join(dir, 'grad.json');

  const demo = JSON.parse((await cli('cross-demo', specPath)).stdout);
  assert.equal(demo.dispatches, 3);
  const run = JSON.parse((await cli('cross', specPath, artPath)).stdout);
  assert.equal(run.system.valid, true);
  assert.equal(run.system.dispatched, 28);
  assert.equal(run.system.delivered, 20);
  assert.equal(run.system.staged, 8);
  assert.ok(run.staging.length === 3);
  assert.ok(run.staged.some((r: {reason: string}) => r.reason === 'no-receiver-window'));

  const replay = JSON.parse((await cli('cross-replay', artPath)).stdout);
  assert.equal(replay.consistent, true);
  assert.deepEqual(replay.differences, []);

  await writeDocument(gradPath, {settlement: 'ST-0001', domain: 'east',
    stations: crossDemoDocument().stations, residuals: [1.25]});
  const grad = JSON.parse((await cli('cross-grad', artPath, gradPath)).stdout);
  assert.ok(grad.innerProductError < 1e-12);
  close(grad.byDispatch['we-001'][0], 0.5, 1e-12);
  close(grad.byDispatch['we-002'][1], 0.07, 1e-12);

  // 损坏制品被指纹拦截，命令以非零退出。
  const raw = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(artPath, 'utf8')));
  raw.body.settlements[0]!.totals.rain ??= [0, 0, 0];
  raw.body.settlements[0]!.totals.dispatched[0] += 1;
  await writeText(artPath + '.bad', canonical(raw));
  await assert.rejects(cli('cross-replay', artPath + '.bad'), (error: unknown) => {
    const e = error as {code?: number; stderr?: string; message?: string};
    assert.equal(e.code, 1);
    return /指纹|制品/.test(String(e.message ?? '') + (e.stderr ?? ''));
  });
});
