// Deterministic, zero-egress mock scenario for CHG-011 (组合商品批量上架无响应).
// Serves the exact API contract consumed by TSK-229 boruiake-admin-console (/admin/api/*).
// Strictly separates:
//  - client submit attempts (capturedRequests) vs. proxy blocks (blockedRequests)
//  - temporary mock session state vs. real DB persistence (A4/A5 remain pending!).

export const CHG_011_SAMPLE_VERSION = 'chg-011-sample-v1';

export function createChg011InitialState() {
  const spuId = 'SPU-COMBO-20261206001';
  const spuName = '冬季精选组合礼盒（6 SKU 组合）';
  const baseSkus = [
    { skuId: 'SP20261206001-001', spec: '礼盒装 · 规格 A', supplyPrice: 1.0, pointsSalePrice: 10, available: 50 },
    { skuId: 'SP20261206001-002', spec: '礼盒装 · 规格 B', supplyPrice: 1.0, pointsSalePrice: 10, available: 45 },
    { skuId: 'SP20261206001-003', spec: '礼盒装 · 规格 C', supplyPrice: 1.0, pointsSalePrice: 10, available: 40 },
    { skuId: 'SP20261206001-004', spec: '礼盒装 · 规格 D', supplyPrice: 1.0, pointsSalePrice: 10, available: 35 },
    { skuId: 'SP20261206001-005', spec: '礼盒装 · 规格 E', supplyPrice: 1.0, pointsSalePrice: 10, available: 30 },
    { skuId: 'SP20261206001-006', spec: '礼盒装 · 规格 F', supplyPrice: 1.0, pointsSalePrice: 10, available: 25 },
  ];

  return {
    scenarioId: 'chg-011-combo-publish',
    sampleVersion: CHG_011_SAMPLE_VERSION,
    resetCount: 0,
    publishBehavior: 'normal', // 'normal' | 'delay_success' | 'explicit_error'
    delayMs: 500,
    errorMessage: '模拟上游库存校验服务超时，请稍后重试',
    items: baseSkus.map((s) => ({
      spuId,
      spuName,
      skuId: s.skuId,
      spec: s.spec,
      categoryId: 'CAT-GIFT',
      categoryName: '文旅礼盒',
      supplierId: 'SUP-001',
      supplierName: '博锐优选供应商',
      supplyPrice: s.supplyPrice,
      saleAmount: 1.0,
      pointsSalePrice: s.pointsSalePrice,
      available: s.available,
      stock: 0,
      published: false,
      skuStatus: 'draft',
    })),
    publishedByIdempotencyKey: {},
    capturedRequests: [],
    publishAttemptCount: 0,
    concurrentPublishPeak: 0,
    inFlightPublishCount: 0,
  };
}

function normalizeAdminApiPath(rawPath) {
  const noQuery = String(rawPath || '/').split('?')[0];
  // Strip /run/<runId> and /admin/api or /api prefixes
  const stripped = noQuery
    .replace(/^\/run\/[^/]+/, '')
    .replace(/^\/admin\/api/, '')
    .replace(/^\/api/, '');
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
}

export async function handleChg011MockRequest({ method, rawPath, query, headers, bodyObj, state }) {
  const m = String(method || 'GET').toUpperCase();
  const sub = normalizeAdminApiPath(rawPath);

  // 1. Auth & Shell endpoints required by admin-console
  if (m === 'GET' && sub === '/auth/me') {
    return {
      matched: true,
      status: 200,
      body: {
        code: 0,
        message: 'ok',
        data: {
          id: 'mock-admin-01',
          userId: 'mock-admin-01',
          username: 'mock_verifier',
          name: '离线模拟验收员',
          role: 'SUPER_ADMIN',
          roleName: '平台管理员（本地模拟）',
          permissions: ['*'],
        },
      },
    };
  }

  if (m === 'POST' && (sub === '/auth/login' || sub === '/auth/refresh')) {
    return {
      matched: true,
      status: 200,
      body: {
        code: 0,
        message: 'ok',
        data: {
          accessToken: 'mock-local-session-token',
          tokenType: 'Bearer',
          expiresIn: 3600,
          user: {
            id: 'mock-admin-01',
            username: 'mock_verifier',
            name: '离线模拟验收员',
            role: 'SUPER_ADMIN',
            roleName: '平台管理员（本地模拟）',
          },
        },
      },
    };
  }

  // 2. Reference filter endpoints
  if (m === 'GET' && sub === '/categories') {
    return {
      matched: true,
      status: 200,
      body: {
        code: 0,
        message: 'ok',
        data: {
          list: [{ id: 'CAT-GIFT', categoryId: 'CAT-GIFT', name: '文旅礼盒', level: 1, parentCategoryId: '' }],
          total: 1,
        },
      },
    };
  }

  if (m === 'GET' && sub === '/suppliers') {
    return {
      matched: true,
      status: 200,
      body: {
        code: 0,
        message: 'ok',
        data: {
          list: [{ id: 'SUP-001', supplierId: 'SUP-001', name: '博锐优选供应商', supplierName: '博锐优选供应商' }],
          total: 1,
        },
      },
    };
  }

  if (m === 'GET' && sub === '/stores') {
    return {
      matched: true,
      status: 200,
      body: {
        code: 0,
        message: 'ok',
        data: {
          list: [{ id: 'STR-001', storeId: 'STR-001', name: '博锐测试门店 A', storeName: '博锐测试门店 A' }],
          total: 1,
        },
      },
    };
  }

  // 3. Product pool items (supply / sellable / supplier)
  if (m === 'GET' && sub === '/product-pools/items') {
    const poolType = String(query?.get?.('poolType') || 'supply');
    const keyword = String(query?.get?.('keyword') || '')
      .trim()
      .toLowerCase();
    let rows = state.items;
    if (poolType === 'sellable') {
      rows = rows.filter((x) => x.published);
    }
    if (keyword) {
      rows = rows.filter(
        (x) => x.skuId.toLowerCase().includes(keyword) || x.spuName.toLowerCase().includes(keyword),
      );
    }
    return {
      matched: true,
      status: 200,
      body: {
        code: 0,
        message: 'ok',
        data: {
          list: rows.map((r) => ({ ...r })),
          items: rows.map((r) => ({ ...r })),
          total: rows.length,
          page: Number(query?.get?.('page') || 1),
          size: Number(query?.get?.('size') || 20),
        },
      },
    };
  }

  // 4. Batch publish endpoint (CHG-011 core target!)
  if (m === 'POST' && sub === '/product-pools/publish') {
    const reqItems = Array.isArray(bodyObj?.items) ? bodyObj.items : [];
    const idemKey = String(headers?.['idempotency-key'] || headers?.['Idempotency-Key'] || '').trim();
    const attemptAt = new Date().toISOString();

    state.publishAttemptCount += 1;
    state.inFlightPublishCount += 1;
    if (state.inFlightPublishCount > state.concurrentPublishPeak) {
      state.concurrentPublishPeak = state.inFlightPublishCount;
    }

    const captured = {
      id: `cap_${Date.now().toString(36)}_${state.publishAttemptCount}`,
      at: attemptAt,
      method: 'POST',
      path: '/admin/api/product-pools/publish',
      idempotencyKey: idemKey || null,
      behavior: state.publishBehavior,
      items: reqItems.map((it) => ({
        skuId: String(it?.skuId || ''),
        saleAmount: Number(it?.saleAmount),
        stock: Number(it?.stock),
        pointsSalePrice: Number(it?.pointsSalePrice),
      })),
      forwardedToRemote: false,
    };
    state.capturedRequests.push(captured);

    try {
      if (state.publishBehavior === 'delay_success') {
        await new Promise((r) => setTimeout(r, Math.max(50, Math.min(3000, Number(state.delayMs || 500)))));
      }

      if (state.publishBehavior === 'explicit_error') {
        captured.outcomeStatus = 500;
        return {
          matched: true,
          status: 500,
          body: {
            code: 50001,
            message: state.errorMessage || '模拟批量上架失败（明确错误）',
            data: null,
          },
        };
      }

      const publishedSkuIds = [];
      const skippedSkuIds = [];
      const resultItems = [];

      for (const reqIt of reqItems) {
        const sku = state.items.find((x) => x.skuId === String(reqIt?.skuId || ''));
        if (!sku) continue;
        const already = Boolean(sku.published);
        if (already) {
          skippedSkuIds.push(sku.skuId);
        } else {
          sku.saleAmount = Number(reqIt.saleAmount);
          sku.stock = Number(reqIt.stock);
          sku.pointsSalePrice = Number(reqIt.pointsSalePrice);
          sku.published = true;
          sku.skuStatus = 'on_sale';
          publishedSkuIds.push(sku.skuId);
        }
        resultItems.push({
          skuId: sku.skuId,
          saleAmount: sku.saleAmount,
          stock: sku.stock,
          pointsSalePrice: sku.pointsSalePrice,
          shelfStatus: 'ON_SALE',
          published: true,
          publishedNow: !already,
          alreadyPublished: already,
          beforeStage: already ? 'sellable' : 'supply',
          afterStage: 'sellable',
        });
      }

      captured.outcomeStatus = 200;
      return {
        matched: true,
        status: 200,
        body: {
          code: 0,
          message: 'ok',
          data: {
            shelfStatus: 'ON_SALE',
            publishedSkuIds,
            skippedSkuIds,
            publishedCount: publishedSkuIds.length,
            skippedCount: skippedSkuIds.length,
            totalCount: resultItems.length,
            alreadyPublished: publishedSkuIds.length === 0 && skippedSkuIds.length > 0,
            changed: publishedSkuIds.length > 0,
            operatedAt: new Date().toISOString(),
            operatorId: 'mock-admin-01',
            operatorName: '离线模拟验收员',
            simulatedOnly: true,
            items: resultItems,
          },
        },
      };
    } finally {
      state.inFlightPublishCount = Math.max(0, state.inFlightPublishCount - 1);
    }
  }

  // Unmatched request: NEVER return fake 200 and NEVER forward upstream!
  return { matched: false };
}

// Explicitly selected existing sample. The workbench never infers permission from a change ID.
export function openSample() {
  const state = createChg011InitialState();
  const data = JSON.stringify({
    accessToken: 'mock-local-session-token',
    refreshToken: 'mock-local-refresh-token',
    tokenType: 'Bearer',
    expiresIn: 3600,
    user: {
      subjectId: 'mock-admin-01',
      name: '离线模拟验收员',
      scope: 'ADMIN',
      roleName: '平台管理员',
      orgName: '本地样本',
      status: 'ACTIVE',
      permissionSnapshotAvailable: true,
      permissionPointCodes: ['*'],
      funcPerms: ['*'],
    },
  });
  return {
    state,
    storage: { admin_console_session: JSON.stringify({ type: 'string', data }) },
    handle: (request) => handleChg011MockRequest({ ...request, state }),
    setBehavior(value) {
      state.publishBehavior = value;
      state.delayMs = 1800;
      state.errorMessage = '库存服务暂时不可用';
    },
  };
}
const select = {
  op: 'click',
  css: '.pp-group-row .pc-check, .pp-group-row .pp-group-name, .pp-group-row .pp-arrow',
  expectedCss: '.pc-check',
  choose: true,
  label: '勾选商品组的复选框 pc-check，不能点名称或展开箭头',
};
const open = { op: 'click', text: '上架', label: '打开上架设置' };
const fill = (value, count = 6) => ({
  op: 'fill',
  css: '.pp-sku--plain:visible >> xpath=ancestor::tr[1] >> td:last-child input',
  value,
  count,
  label: '逐行填写上架库存 ' + value,
});
const price = {
  op: 'fill',
  css: 'tr:has(.pp-sku--plain) >> nth=0 >> td:nth-last-child(2) input',
  value: '12',
  from: '10',
  label: '首行积分价从 10 改为 12',
};
const submit = { op: 'click', text: '确认上架', label: '点击确认上架' };
const calls = (count) => ({
  op: 'network',
  method: 'POST',
  path: '/product-pools/publish',
  count,
  label: '核对页面提交次数为 ' + count,
});
const feedback = (value) => ({ op: 'contains', value, label: '观察反馈「' + value + '」' });
const success = feedback('已上架 6 个 SKU');
export function samplePlans() {
  const items = createChg011InitialState().items;
  return [
    {
      title: '零库存拦截',
      expected: '出现零库存提示，六行高亮，未尝试提交',
      plan: [
        select,
        open,
        fill('0'),
        submit,
        feedback('上架库存均为 0'),
        { op: 'visible', css: 'tr.pp-row--invalid', count: 6, label: '检查六行错误高亮' },
        calls(0),
      ],
    },
    {
      title: '积分价随批量提交',
      expected: '页面仅提交一次，核对六个 SKU 的身份、库存和积分价',
      plan: [
        select,
        open,
        fill('10'),
        price,
        submit,
        success,
        {
          ...calls(1),
          rows: 'items',
          key: 'skuId',
          expected: items.map((x, i) => ({ skuId: x.skuId, pointsSalePrice: i === 0 ? 12 : 10, stock: 10 })),
        },
      ],
    },
    {
      title: '失败重试与防重',
      expected: '错误可见，重试期间防重复，成功有反馈',
      plan: [
        select,
        open,
        fill('10'),
        { op: 'behavior', value: 'explicit_error', label: '已有样本返回失败' },
        submit,
        feedback('库存服务暂时不可用'),
        calls(1),
        { op: 'behavior', value: 'delay_success', label: '切换为延迟响应' },
        submit,
        feedback('上架中'),
        { op: 'repeat', label: '等待期间在原位再次点击' },
        success,
        calls(2),
      ],
    },
    { title: '重复提交只生效一次', expected: '需要独立测试租户及持久化查询权限' },
    { title: '门店端同步', expected: '需要同一租户的门店端地址、账号和商品标识' },
  ];
}

// Apply boundary inputs only after the executable main flow was observed.
export function boundaryPlans() {
  return [
    {
      title: '库存超出可用量',
      expected: '页面明确提示可用量，拦截提交',
      plan: [select, open, fill('51'), submit, feedback('库存不能超过'), calls(0)],
    },
    {
      title: '积分价为零',
      expected: '指出积分价无效，拦截提交',
      plan: [
        select,
        open,
        fill('10'),
        { ...price, value: '0', label: '将首行积分价改为 0' },
        submit,
        feedback('请填写积分价'),
        calls(0),
      ],
    },
  ];
}
