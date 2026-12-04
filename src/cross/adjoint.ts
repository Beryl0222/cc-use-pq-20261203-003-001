/**
 * 跨区交接的误差回传：接收站点误差先经站点足迹与接收时段落到
 * 接收格×接收窗×相态的梯度场，再沿对齐稀疏表的转置传回发送侧
 * 每笔交接项的三相态边界出流。只有确认行参与；在途/待核质量不贡献梯度。
 */
import { need } from '../grid/mesh.js';
import { PHASES } from '../grid/transport.js';
import { Observer, readStations, type Reading } from '../sensors/footprint.js';
import type { CrossRegionBook } from './book.js';

export interface CrossGradient {
  settlement: string;
  /** 全局交接项序号 × PHASES 的梯度（对齐表转置的直接结果）。 */
  byItem: Float64Array;
  /** 每笔交接编号的三相态边界出流梯度（发送侧可直接作为边界伴随种子）。 */
  byDispatch: Record<string, Float64Array>;
  /** 前向接收量与接收梯度的内积。 */
  forwardDot: number;
  /** 发送出流与回传梯度的内积（转置恒等式另一侧）。 */
  pullbackDot: number;
  /** 两侧内积的相对误差。 */
  innerProductError: number;
}

/** 接收梯度 G 的标准形状与索引。 */
export function receiverGradientLength(cells: number, windows: number): number {
  return cells * windows * PHASES;
}
export function gradientIndex(window: number, cell: number, phase: number, cells: number): number {
  return (window * cells + cell) * PHASES + phase;
}

/**
 * 直接给定接收侧稠密梯度 G（形状 cells*windows*PHASES），
 * 沿指定交割批次的确认行转置回传发送侧。
 */
export function backpropagate(book: CrossRegionBook, settlementId: string,
  receiverGradient: Float64Array): CrossGradient {
  const s = book.settlement(settlementId);
  const link = book.getLink(s.link);
  const toRev = book.driver(link.to, s.driverTo);
  const itemCount = book.allDispatches().reduce((n, d) => n + d.items.length, 0);
  const byItem = s.table.pullback(receiverGradient, toRev.mesh.size, toRev.clock.steps, itemCount);
  // 批次内每笔交接都有回传槽位；没有确认行（整笔在途/待核）时自然为零。
  const byDispatch: Record<string, Float64Array> = {};
  for (const id of s.dispatchIds) byDispatch[id] = new Float64Array(PHASES);
  let forwardDot = 0;
  for (let r = 0; r < s.table.length; r++) {
    const base = gradientIndex(s.table.window[r], s.table.cell[r], 0, toRev.mesh.size);
    const owner = book.itemOwnerOf(s.table.item[r]);
    const item = book.itemAtSeq(s.table.item[r]);
    const g = byDispatch[owner]!;
    for (let p = 0; p < PHASES; p++) {
      g[p]! += s.table.weight[r] * receiverGradient[base + p]!;
      // 前向：确认行分配的质量 × 接收梯度；与转置侧逐项相等。
      forwardDot += s.table.weight[r] * item.mass[p]! * receiverGradient[base + p]!;
    }
  }
  let pullbackDot = 0;
  for (const d of book.allDispatches()) {
    for (const item of d.items) {
      const base = item.seq * PHASES;
      for (let p = 0; p < PHASES; p++) pullbackDot += item.mass[p]! * byItem[base + p]!;
    }
  }
  const scale = Math.max(1, Math.abs(forwardDot), Math.abs(pullbackDot));
  return { settlement: settlementId, byItem, byDispatch, forwardDot, pullbackDot,
    innerProductError: Math.abs(forwardDot - pullbackDot) / scale };
}

export interface StationBackRequest {
  /** 接收站点规程（与单域站点输入同形，start/end 为接收时钟步号）。 */
  stations: unknown;
  /** 每站已归一化残差（prediction-observed)/sigma 的等价乘子。 */
  residuals?: number[];
  /** 每站上游伴随乘子（给定时优先于 residuals，支持自定义上游）。 */
  multipliers?: number[];
}

/**
 * 把接收站点误差沿实际收下的相态灵敏度、面积足迹和半开时间窗
 * 累积成接收梯度场，再经交接转置传回发送侧。
 * 站点覆盖不足/无读数时 Observer 仍按其活动步处理；调用方应只传
 * 实际有误差依据的站点（residuals/multipliers 与 stations 等长）。
 */
export function backpropagateFromStations(book: CrossRegionBook, settlementId: string,
  domainId: string, request: StationBackRequest): CrossGradient {
  const s = book.settlement(settlementId);
  const link = book.getLink(s.link);
  const toRev = book.driver(domainId, s.driverTo);
  need(link.to === domainId, '批次 ' + settlementId + ' 的接收域不是 ' + domainId);
  const stations = readStations(request.stations, toRev.clock.steps);
  const observer = new Observer(toRev.mesh, stations, toRev.clock.steps,
    Math.floor(book.memory / 24));
  const n = stations.length;
  let multipliers: Float64Array;
  if (request.multipliers !== undefined) {
    need(Array.isArray(request.multipliers) && request.multipliers.length === n, '站点乘子形状不符');
    multipliers = Float64Array.from(request.multipliers);
  } else if (request.residuals !== undefined) {
    need(Array.isArray(request.residuals) && request.residuals.length === n, '站点残差形状不符');
    multipliers = Float64Array.from(request.residuals);
  } else {
    multipliers = new Float64Array(n);
  }
  const gradient = new Float64Array(receiverGradientLength(toRev.mesh.size, toRev.clock.steps));
  const fakeReadings: Reading[] = stations.map((st, i) => ({
    key: st.key, start: st.start, end: st.end, coverage: 1,
    prediction: null, observed: null,
    residual: request.residuals?.[i] ?? null, state: 'scored',
  }));
  for (let t = 0; t < toRev.clock.steps; t++) {
    const local = observer.pullback(t, fakeReadings, multipliers);
    gradient.set(local, t * toRev.mesh.size * PHASES);
  }
  return backpropagate(book, settlementId, gradient);
}
