// Business-specific runtime presets isolated from the generic runtime engine.
// Any newly imported multi-repo project works via generic auto-detection in runtime-profile.mjs;
// presets only enrich well-known workspace repos with port, proxy prefix, upstream args, and auth probe.

const BORUI_REMOTE_ORIGIN = process.env.ENGR_REAL_HOST
  ? `https://${process.env.ENGR_REAL_HOST}`
  : 'https://test.boriq.cn';

function boruiBffStartArgs(port) {
  return [
    '-jar',
    '${artifact}',
    `--server.port=${port}`,
    '--mock.delay-ms=0',
    `--auth-center.token-exchange-url=${BORUI_REMOTE_ORIGIN}/svc/auth-center/oauth2/token`,
    `--member-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/member-center`,
    `--points-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/points-center`,
    `--supplier-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/supplier-center`,
    `--store-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/store-center`,
    `--permission-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/permission-center`,
    `--account-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/account-center`,
    `--product-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/product-center`,
    `--approval-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/approval-center`,
    `--fulfillment-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/fulfillment-center`,
    `--trade-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/trade-center`,
    `--settlement-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/settlement-center`,
    `--audit-center.base-url=${BORUI_REMOTE_ORIGIN}/svc/audit-center`,
  ];
}

export function resolveRuntimePreset(repo) {
  const name = String(repo?.name || '').toLowerCase();
  const baseBranch = String(repo?.branch || 'master');

  if (/admin[-_]console$/.test(name)) {
    return {
      version: 1,
      kind: 'frontend_spa',
      source: 'preset',
      surfaceKey: 'admin',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['npm', 'run', 'build:h5'],
        typecheckArgv: ['npm', 'run', 'type-check'],
        artifacts: ['dist/build/h5', 'dist'],
        timeoutMs: 180000,
      },
      start: null,
      proxy: {
        prefix: '/admin',
        stripPrefix: '/admin',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: {
        path: '/admin/api/auth/me',
        method: 'GET',
        credential: 'bearer',
        tokenStorageKey: 'admin_console_session',
        tokenJsonPath: 'accessToken',
        successStatuses: [200],
        unauthorizedStatuses: [401, 403],
      },
    };
  }

  if (/store[-_]console$/.test(name)) {
    return {
      version: 1,
      kind: 'frontend_spa',
      source: 'preset',
      surfaceKey: 'store',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['npm', 'run', 'build:h5'],
        typecheckArgv: ['npm', 'run', 'type-check'],
        artifacts: ['dist/build/h5', 'dist'],
        timeoutMs: 180000,
      },
      start: null,
      proxy: {
        prefix: '/store',
        stripPrefix: '/store',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: {
        path: '/store/api/auth/me',
        method: 'GET',
        credential: 'bearer',
        tokenStorageKey: 'store_console_session',
        tokenJsonPath: 'accessToken',
        successStatuses: [200],
        unauthorizedStatuses: [401, 403],
      },
    };
  }

  if (/supply[-_]console$/.test(name)) {
    return {
      version: 1,
      kind: 'frontend_spa',
      source: 'preset',
      surfaceKey: 'supplier',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['npm', 'run', 'build:h5'],
        typecheckArgv: ['npm', 'run', 'type-check'],
        artifacts: ['dist/build/h5', 'dist'],
        timeoutMs: 180000,
      },
      start: null,
      proxy: {
        prefix: '/supplier',
        stripPrefix: '/supplier',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: {
        path: '/supplier/api/auth/me',
        method: 'GET',
        credential: 'bearer',
        tokenStorageKey: 'supplier_access_token',
        successStatuses: [200],
        unauthorizedStatuses: [401, 403],
      },
    };
  }

  if (/mall[-_]miniapp$/.test(name)) {
    return {
      version: 1,
      kind: 'frontend_spa',
      source: 'preset',
      surfaceKey: 'mall',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['npm', 'run', 'build:h5'],
        typecheckArgv: ['npm', 'run', 'type-check'],
        artifacts: ['dist/build/h5', 'dist'],
        timeoutMs: 180000,
      },
      start: null,
      proxy: {
        prefix: '/mall',
        stripPrefix: '/mall',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: null,
    };
  }

  if (/mock[-_]bff[-_]admin$/.test(name)) {
    const port = Number(process.env.ENGR_LOCAL_ADMIN_BFF_PORT || 8089);
    return {
      version: 1,
      kind: 'local_backend',
      source: 'preset',
      surfaceKey: 'admin',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['mvn', '-q', '-Dmaven.test.skip=true', 'package'],
        artifacts: ['target/mock-bff-admin.jar', 'target/*.jar'],
        timeoutMs: 240000,
      },
      start: {
        argv: ['java', ...boruiBffStartArgs('${port}')],
        port,
        healthPath: '/api/health',
        healthTimeoutMs: 60000,
      },
      proxy: {
        prefix: '/admin/api',
        stripPrefix: '/admin',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: null,
    };
  }

  if (/mock[-_]bff[-_]store$/.test(name)) {
    const port = Number(process.env.ENGR_LOCAL_STORE_BFF_PORT || 8091);
    return {
      version: 1,
      kind: 'local_backend',
      source: 'preset',
      surfaceKey: 'store',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['mvn', '-q', '-Dmaven.test.skip=true', 'package'],
        artifacts: ['target/mock-bff-store.jar', 'target/*.jar'],
        timeoutMs: 240000,
      },
      start: {
        argv: ['java', ...boruiBffStartArgs('${port}')],
        port,
        healthPath: '/api/health',
        healthTimeoutMs: 60000,
      },
      proxy: {
        prefix: '/store/api',
        stripPrefix: '/store',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: null,
    };
  }

  if (/mock[-_]bff[-_]supplier$/.test(name)) {
    const port = Number(process.env.ENGR_LOCAL_SUPPLIER_BFF_PORT || 8092);
    return {
      version: 1,
      kind: 'local_backend',
      source: 'preset',
      surfaceKey: 'supplier',
      baseBranch,
      cwd: '.',
      build: {
        argv: ['mvn', '-q', '-Dmaven.test.skip=true', 'package'],
        artifacts: ['target/mock-bff-supplier.jar', 'target/*.jar'],
        timeoutMs: 240000,
      },
      start: {
        argv: ['java', ...boruiBffStartArgs('${port}')],
        port,
        healthPath: '/api/health',
        healthTimeoutMs: 60000,
      },
      proxy: {
        prefix: '/supplier/api',
        stripPrefix: '/supplier',
        remoteOrigin: BORUI_REMOTE_ORIGIN,
      },
      authProbe: null,
    };
  }

  return null;
}
