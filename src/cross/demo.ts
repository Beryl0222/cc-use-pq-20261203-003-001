/**
 * 山口两侧的可复现演示规程：西坡 3×2 网格、两步时钟；
 * 东坡初版 3×3 网格、两步且总时长更短的时钟。共享边 x=3（沿 y）。
 * 包含一笔迟到且超出允许交换时段的交割、一笔反向回流，
 * 以及可供误差回传使用的东坡站点。
 */
export function crossDemoDocument() {
  return {
    label: '山口雨雪跨区交接演示',
    memory: 64 * 1024 * 1024,
    domains: [
      {
        id: 'west',
        grid: { x: [0, 1, 2, 3], y: [0, 1, 2] },
        clock: { origin: 0, durations: [0.5, 0.5] },
      },
      {
        id: 'east',
        grid: { x: [3, 4, 5, 6], y: [0, 0.7, 1.6, 2] },
        clock: { origin: 0, durations: [0.3, 0.4] },
        // 晚到的新版网格驱动（演示恢复后按新驱动重算；不参与首次登记）。
        laterDriver: {
          grid: { x: [3, 4.5, 6], y: [0, 0.5, 1, 1.5, 2] },
          clock: { origin: 0, durations: [0.25, 0.25, 0.25, 0.25] },
        },
      },
    ],
    links: [
      {
        key: 'pass-we',
        from: 'west',
        to: 'east',
        contact: { axis: 'y', at: 3, from: 0, to: 2 },
        time: [0, 1],
        coverage: [0, 2],
        maxEdges: 200000,
      },
      {
        key: 'pass-ew',
        from: 'east',
        to: 'west',
        contact: { axis: 'y', at: 3, from: 0, to: 2 },
        time: [0, 1],
        maxEdges: 200000,
      },
    ],
    dispatches: [
      {
        id: 'we-001',
        link: 'pass-we',
        step: 0,
        sourceDigest: 'west-run-demo',
        items: [
          { cell: 2, mass: [10, 4, 0] },
        ],
      },
      {
        id: 'we-002',
        link: 'pass-we',
        step: 1,
        arrival: [0.6, 1.1],
        sourceDigest: 'west-run-demo',
        items: [
          { cell: 5, mass: [0, 8, 2] },
        ],
      },
      {
        id: 'ew-001',
        link: 'pass-ew',
        step: 1,
        sourceDigest: 'east-run-r1',
        items: [
          { cell: 3, mass: [2, 2, 0] },
        ],
      },
    ],
    stations: [
      {
        key: '东坡接边雨量站',
        region: [3, 0.6, 4, 1.7],
        start: 0,
        end: 2,
        phases: [1, 0.4, 0],
        value: null,
        sigma: 0.05,
        minimum: 0.5,
      },
    ],
  };
}

/** 东坡晚到的新网格驱动（用于 realignDomain 演示与测试）。 */
export function eastLaterDriver() {
  return {
    id: 'east',
    grid: { x: [3, 4.5, 6], y: [0, 0.5, 1, 1.5, 2] },
    clock: { origin: 0, durations: [0.25, 0.25, 0.25, 0.25] },
  };
}

/** 与演示批次配套的站点误差请求（归一化残差）。 */
export function demoStationGradientRequest() {
  return { stations: crossDemoDocument().stations, residuals: [1.25] };
}
