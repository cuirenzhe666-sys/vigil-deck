(function (root) {
  'use strict';
  var SM = root.VigilState;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  var PROFILES = [
    {
      id: 's-checkout', label: 'checkout-web', cwd: '~/code/checkout-web', branch: 'feat/refund-idem',
      harness: 'claude-code', model: 'sonnet',
      prompt: '给退款接口加上幂等校验，补充单元测试',
      steps: [
        ['Read', { file_path: 'src/refund/service.ts' }],
        ['Grep', { pattern: 'idempotency' }],
        ['Edit', {
          file_path: 'src/refund/service.ts',
          old_string: 'export async function refund(orderId: string) {\n  const order = await db.orders.find(orderId);\n  return stripe.refunds.create({ payment_intent: order.piId });\n}',
          new_string: 'export async function refund(orderId: string, key: string) {\n  const order = await db.orders.find(orderId);\n  return stripe.refunds.create(\n    { payment_intent: order.piId },\n    { idempotencyKey: `${orderId}:${key}` }\n  );\n}'
        }],
        ['Bash', { command: 'npx vitest run tests/refund.spec.ts' }],
        ['Edit', {
          file_path: 'tests/refund.spec.ts',
          old_string: "it('refunds order', async () => {\n  const r = await refund('ord_1');\n});",
          new_string: "it('deduplicates concurrent refund calls', async () => {\n  const [a, b] = await Promise.all([refund('ord_1', 'k1'), refund('ord_1', 'k1')]);\n  expect(a.id).toBe(b.id);\n});"
        }],
        ['Bash', { command: 'npx tsc --noEmit' }]
      ]
    },
    {
      id: 's-payment', label: 'payment-api', cwd: '~/code/payment-api', branch: 'fix/webhook-timeout',
      harness: 'claude-code', model: 'opus',
      prompt: '排查支付回调偶发超时，把重试改成指数退避',
      steps: [
        ['Read', { file_path: 'src/payments/retry.ts' }],
        ['Edit', {
          file_path: 'src/payments/retry.ts',
          old_string: 'for (let i = 0; i < 3; i++) {\n  await sleep(500);\n  await sendWebhook(payload);\n}',
          new_string: 'for (let attempt = 0; attempt < maxRetries; attempt++) {\n  const backoffMs = baseDelayMs * Math.pow(2, attempt) + jitter();\n  await sleep(Math.min(backoffMs, maxDelayMs));\n  await sendWebhook(payload, timeoutMs);\n}'
        }],
        ['Bash', { command: 'pnpm test -- webhook' }],
        ['Edit', {
          file_path: 'src/payments/config.ts',
          old_string: 'export const retryTimeoutMs = 30000;',
          new_string: 'export const retryTimeoutMs = 12000;\nexport const maxRetryAttempts = 5;'
        }],
        ['Bash', { command: 'pnpm run lint' }]
      ]
    },
    {
      id: 's-eval', label: 'eval-harness', cwd: '~/lab/eval-harness', branch: 'exp/math-500',
      harness: 'codex', model: 'codex',
      prompt: '跑完剩余 3 个评测分片并汇总准确率报告',
      steps: [
        ['Bash', { command: 'python evals/run.py --shard 2 --limit 200' }],
        ['Edit', {
          file_path: 'evals/config.yaml',
          old_string: 'batch_size: 16\nmax_tokens: 1024',
          new_string: 'batch_size: 32\nmax_tokens: 2048\nnum_threads: 8'
        }],
        ['Bash', { command: 'python evals/aggregate.py --out report.md' }]
      ]
    },
    {
      id: 's-infra', label: 'infra-terraform', cwd: '~/ops/infra-terraform', branch: 'chore/redis-upgrade',
      harness: 'claude-code', model: 'sonnet',
      prompt: '把预发环境的 Redis 实例规格升级到 cache.r6g.xlarge',
      steps: [
        ['Edit', {
          file_path: 'envs/staging.tfvars',
          old_string: 'redis_node_type = "cache.t3.micro"',
          new_string: 'redis_node_type = "cache.r6g.xlarge"'
        }],
        ['Bash', { command: 'terraform plan -out=tfplan' }]
      ]
    },
    {
      id: 's-docs', label: 'docs-site', cwd: '~/code/docs-site', branch: 'docs/v2-api',
      harness: 'claude-code', model: 'sonnet',
      prompt: '根据最新的 OpenAPI 文件更新全部接口示例',
      steps: [
        ['Edit', {
          file_path: 'docs/api/refunds.md',
          old_string: 'POST /v1/refunds\nBody: { "order_id": "..." }',
          new_string: 'POST /v1/refunds\nHeaders: Idempotency-Key: <uuid>\nBody: { "order_id": "...", "amount": 2000 }'
        }],
        ['Bash', { command: 'npm run docs:build' }]
      ]
    },
    {
      id: 's-rust', label: 'rust-cli', cwd: '~/oss/rust-cli', branch: 'perf/zero-copy',
      harness: 'codex', model: 'codex',
      prompt: '用零拷贝解析替换掉 JSON 反序列化热点',
      steps: [
        ['Read', { file_path: 'src/parser/mod.rs' }],
        ['Bash', { command: 'cargo bench --bench parser' }]
      ]
    }
  ];

  function VigilSimulator(onUpdate) {
    this.onUpdate = onUpdate || function () {};
    this.state = SM.createState();
    this.stepCursor = {};
    this.timer = null;
    this.paused = false;
    this.silent = false;
    this.holdUntil = {};
    this.tickNum = 0;
    this.customSeq = 0;
    this.seed();
  }

  VigilSimulator.prototype.apply = function (ev) {
    var r = SM.applyEvent(this.state, ev);
    this.state = r.state;
    this.onUpdate(this.state, this.silent ? [] : r.effects);
  };

  VigilSimulator.prototype.fireStep = function (p, ts, forceOk) {
    var idx = (this.stepCursor[p.id] || 0) % p.steps.length;
    this.stepCursor[p.id] = idx + 1;
    var item = p.steps[idx];
    var tool = item[0], input = clone(item[1]);
    var t = ts || Date.now();
    this.apply({ type: 'pre_tool', sessionId: p.id, cwd: p.cwd, tool: tool, input: input, ts: t });
    var ok = typeof forceOk === 'boolean' ? forceOk : Math.random() > 0.1;
    var resp = ok ? { exitCode: 0, stdout: 'ok (128ms)' } : { exitCode: 1, stderr: 'AssertionError: expected 200 to be 201' };
    this.apply({ type: 'post_tool', sessionId: p.id, cwd: p.cwd, tool: tool, input: input, response: resp, ok: ok, ts: t + 40 });
  };

  VigilSimulator.prototype.seed = function () {
    var now = Date.now();
    this.silent = true;
    this.holdUntil = {};
    this.state = SM.createState();
    this.stepCursor = {};
    var P = {};
    PROFILES.forEach(function (p) { P[p.id] = p; });

    // checkout-web: Edit permission with inline code diff (hero review item!)
    this.apply({ type: 'prompt', sessionId: 's-checkout', cwd: P['s-checkout'].cwd, branch: P['s-checkout'].branch, harness: 'claude-code', model: 'sonnet', prompt: P['s-checkout'].prompt, ts: now - 160000 });
    this.fireStep(P['s-checkout'], now - 150000); // Read
    this.fireStep(P['s-checkout'], now - 142000); // Grep
    this.fireStep(P['s-checkout'], now - 130000); // Edit 1 (populates editHistory)
    this.apply({
      type: 'permission_request', sessionId: 's-checkout', cwd: P['s-checkout'].cwd,
      tool: 'Edit',
      input: {
        file_path: 'src/refund/service.ts',
        old_string: 'export async function refund(orderId: string) {\n  const order = await db.orders.find(orderId);\n  return stripe.refunds.create({ payment_intent: order.piId });\n}',
        new_string: 'export async function refund(orderId: string, key: string) {\n  const order = await db.orders.find(orderId);\n  if (!order) throw new Error(`Order ${orderId} not found`);\n  return stripe.refunds.create(\n    { payment_intent: order.piId },\n    { idempotencyKey: `${orderId}:${key}` }\n  );\n}'
      },
      message: 'Claude needs your permission to use Edit',
      ts: now - 38000
    });

    // payment-api: working with real code diffs in editHistory
    this.apply({ type: 'prompt', sessionId: 's-payment', cwd: P['s-payment'].cwd, branch: P['s-payment'].branch, harness: 'claude-code', model: 'opus', prompt: P['s-payment'].prompt, ts: now - 200000 });
    for (var i = 0; i < 5; i++) this.fireStep(P['s-payment'], now - 190000 + i * 18000, true);

    // eval-harness: Codex working
    this.apply({ type: 'prompt', sessionId: 's-eval', cwd: P['s-eval'].cwd, branch: P['s-eval'].branch, harness: 'codex', model: 'codex', prompt: P['s-eval'].prompt, ts: now - 170000 });
    for (var j = 0; j < 4; j++) this.fireStep(P['s-eval'], now - 160000 + j * 21000, true);

    // infra-terraform: Bash permission (terraform apply)
    this.apply({ type: 'prompt', sessionId: 's-infra', cwd: P['s-infra'].cwd, branch: P['s-infra'].branch, harness: 'claude-code', model: 'sonnet', prompt: P['s-infra'].prompt, ts: now - 90000 });
    this.fireStep(P['s-infra'], now - 80000, true);
    this.apply({
      type: 'permission_request', sessionId: 's-infra', cwd: P['s-infra'].cwd, tool: 'Bash',
      input: { command: 'terraform apply tfplan -auto-approve' },
      message: 'Claude needs your permission to use Bash', ts: now - 19000
    });

    // docs-site: AskUserQuestion permission item
    this.apply({ type: 'prompt', sessionId: 's-docs', cwd: P['s-docs'].cwd, branch: P['s-docs'].branch, harness: 'claude-code', model: 'sonnet', prompt: P['s-docs'].prompt, ts: now - 120000 });
    for (var k = 0; k < 3; k++) this.fireStep(P['s-docs'], now - 110000 + k * 12000, true);
    this.apply({
      type: 'permission_request', sessionId: 's-docs', cwd: P['s-docs'].cwd, tool: 'AskUserQuestion',
      input: { questions: [{ question: '示例代码风格统一用 TypeScript 还是 JavaScript？' }] },
      message: 'Claude is waiting for your input on AskUserQuestion', ts: now - 12000
    });

    // auth-gateway: completed session with rich multi-file edits (for Kanban Done + Diff Review)
    this.apply({ type: 'prompt', sessionId: 's-gateway', cwd: '~/code/auth-gateway', label: 'auth-gateway', branch: 'feat/token-rotation', harness: 'claude-code', model: 'sonnet', prompt: '实现 refresh token 轮换机制，并补充并发场景测试', ts: now - 280000 });
    var gwEdits = [
      ['src/auth/token-store.ts',
        'export async function saveToken(userId: string, token: string) {\n  await redis.set(`rt:${userId}`, token, { EX: 3600 });\n}\n\nexport async function getToken(userId: string) {\n  return redis.get(`rt:${userId}`);\n}',
        'export async function rotateToken(userId: string, oldToken: string, nextToken: string) {\n  const current = await redis.get(`rt:${userId}`);\n  if (current !== oldToken) {\n    throw new UnauthorizedError("Refresh token reuse detected");\n  }\n  await redis.multi()\n    .set(`rt:${userId}`, nextToken, { EX: 7200 })\n    .set(`rt:used:${oldToken}`, "1", { EX: 300 })\n    .exec();\n}'],
      ['src/auth/verify.ts',
        'export function verifyAccess(token: string) {\n  return jwt.verify(token, process.env.JWT_SECRET!);\n}',
        'export function verifyAccess(token: string) {\n  return jwt.verify(token, process.env.JWT_SECRET!, {\n    algorithms: ["RS256"],\n    clockTolerance: 5\n  });\n}'],
      ['tests/refresh.spec.ts',
        "describe('token refresh', () => {\n  it('rotates token once', async () => {});\n});",
        "describe('token rotation', () => {\n  it('rejects replayed refresh token', async () => {\n    const first = await rotate('u1', 'old');\n    await expect(rotate('u1', 'old')).rejects.toThrow(UnauthorizedError);\n    expect(first.refreshToken).not.toBe('old');\n  });\n\n  it('handles 10 concurrent refreshes atomically', async () => {\n    const results = await Promise.allSettled(\n      Array.from({ length: 10 }, () => rotate('u1', 'base'))\n    );\n    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);\n  });\n});"]
    ];
    var selfRef = this;
    gwEdits.forEach(function (e, i) {
      var input = { file_path: e[0], old_string: e[1], new_string: e[2] };
      selfRef.apply({ type: 'pre_tool', sessionId: 's-gateway', tool: 'Edit', input: input, ts: now - 260000 + i * 25000 });
      selfRef.apply({ type: 'post_tool', sessionId: 's-gateway', tool: 'Edit', input: input, response: { ok: true }, ok: true, ts: now - 255000 + i * 25000 });
    });
    this.apply({ type: 'post_tool', sessionId: 's-gateway', tool: 'Bash', input: { command: 'npm run test:auth' }, response: { exitCode: 0 }, ok: true, ts: now - 180000 });
    this.apply({ type: 'stop', sessionId: 's-gateway', summary: '已实现 refresh token 原子轮换与重放拦截，新增 8 个并发测试全部通过', ts: now - 170000 });

    // rust-cli: idle
    this.apply({ type: 'session_start', sessionId: 's-rust', cwd: P['s-rust'].cwd, branch: P['s-rust'].branch, harness: 'codex', model: 'codex', ts: now - 60000 });
    this.apply({ type: 'idle', sessionId: 's-rust', ts: now - 59000 });

    this.silent = false;
  };

  VigilSimulator.prototype.start = function () {
    var self = this;
    this.stop();
    this.timer = setInterval(function () {
      if (!self.paused) self.tick();
    }, 2300);
  };

  VigilSimulator.prototype.stop = function () {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  };

  VigilSimulator.prototype.tick = function () {
    this.tickNum++;
    var now = Date.now();
    var self = this;
    var list = SM.listSessions(this.state);
    var working = list.filter(function (s) {
      return s.status === 'working' && (!self.holdUntil[s.id] || self.holdUntil[s.id] < now);
    });

    if (!working.length) return;

    var picks = working.sort(function () { return Math.random() - 0.5; }).slice(0, working.length > 2 ? 2 : 1);
    picks.forEach(function (s) {
      var p = self.profileFor(s.id);
      var cursor = self.stepCursor[p.id] || 0;
      if (s.customPlan && cursor >= s.customPlan.length) {
        self.apply({ type: 'stop', sessionId: s.id, summary: s.customSummary || '已完成你交代的任务并通过检查，请验收 Diff', ts: now });
        return;
      }
      if (!s.customPlan && cursor > 0 && cursor % p.steps.length === 0) {
        var summaries = [
          '已完成代码修改并通过本地测试，请 review 后合并',
          '定位到根因并完成修复，新增 4 个回归测试',
          '重构完成，基准测试性能提升 38%'
        ];
        self.apply({ type: 'stop', sessionId: s.id, summary: summaries[Math.floor(Math.random() * summaries.length)], ts: now });
        self.stepCursor[p.id] = 0;
        return;
      }
      if (!s.customPlan && Math.random() < 0.08) {
        self.apply({
          type: 'permission_request', sessionId: s.id, cwd: s.cwd, tool: 'Bash',
          input: { command: 'git push origin ' + (s.branch || 'HEAD') },
          message: 'Claude needs your permission to use Bash', ts: now
        });
        return;
      }
      var stepIdx = cursor;
      self.fireStep(p, now);
      // mid-way of a custom task, ask permission once so user can try approving
      if (s.customPlan && stepIdx === 1) {
        setTimeout(function () {
          if (self.state.sessions[s.id] && self.state.sessions[s.id].status === 'working') {
            self.apply({
              type: 'permission_request', sessionId: s.id, cwd: s.cwd, tool: 'Bash',
              input: { command: 'npm run test:unit' }, message: 'Claude needs your permission to use Bash', ts: Date.now()
            });
          }
        }, 900);
      }
    });

    if (this.tickNum % 8 === 0) {
      var candidates = SM.listSessions(this.state).filter(function (s) {
        return (s.status === 'idle') && !s.customPlan;
      });
      if (candidates.length) {
        var c = candidates[0];
        this.apply({ type: 'prompt', sessionId: c.id, prompt: '顺手把代码里的类型定义补全一下', ts: now });
      }
    }
  };

  VigilSimulator.prototype.profileFor = function (id) {
    var found = PROFILES.filter(function (p) { return p.id === id; })[0];
    if (found) return found;
    var s = this.state.sessions[id];
    if (s && s.customSteps) {
      return {
        id: id, label: s.label, cwd: s.cwd, branch: s.branch || 'main', harness: s.harness || 'claude-code',
        prompt: s.lastPrompt, steps: s.customSteps
      };
    }
    return {
      id: id, label: s ? s.label : id, cwd: s ? s.cwd : '', branch: 'main', harness: s ? s.harness : 'claude-code',
      prompt: '继续当前任务',
      steps: [
        ['Read', { file_path: 'src/index.ts' }],
        ['Edit', { file_path: 'src/index.ts', old_string: 'export const version = 1;', new_string: 'export const version = 2;\nexport const ready = true;' }],
        ['Bash', { command: 'npm test' }]
      ]
    };
  };

  VigilSimulator.prototype.createTask = function (opts) {
    this.customSeq++;
    var id = 's-custom-' + this.customSeq;
    var cwd = (opts.cwd || '~/code/new-feature').trim();
    var label = (opts.label || '').trim() || cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ('task-' + this.customSeq);
    var harness = opts.harness === 'codex' ? 'codex' : 'claude-code';
    var prompt = (opts.prompt || '实现一个新功能').trim();

    var steps = [
      ['Read', { file_path: 'package.json' }],
      ['Grep', { pattern: 'TODO' }],
      ['Edit', {
        file_path: 'src/feature.ts',
        old_string: 'export function run(input: string) {\n  return input;\n}',
        new_string: 'export function run(input: string) {\n  // ' + prompt.slice(0, 36).replace(/\n/g, ' ') + '\n  return input.trim();\n}'
      }],
      ['Bash', { command: 'npm test' }]
    ];
    if (/文档|readme|doc/i.test(prompt)) {
      steps[2] = ['Write', {
        file_path: 'README.md',
        content: '# ' + label + '\n\n## 功能说明\n\n' + prompt + '\n\n## 快速开始\n\n`npm install && npm start`\n'
      }];
    }

    var s = {
      customPlan: true,
      customSteps: steps,
      customSummary: '已根据你的指令完成「' + prompt.slice(0, 24) + '」并跑通基础测试'
    };
    this.apply({ type: 'session_start', sessionId: id, cwd: cwd, label: label, branch: opts.branch || 'feat/' + this.customSeq, harness: harness, model: harness, ts: Date.now() });
    this.apply({ type: 'prompt', sessionId: id, prompt: prompt, ts: Date.now() });
    this.state.sessions[id].customPlan = true;
    this.state.sessions[id].customSteps = steps;
    this.state.sessions[id].customSummary = s.customSummary;
    this.stepCursor[id] = 0;

    var self = this;
    setTimeout(function () { self.fireStep(self.profileFor(id), Date.now(), true); }, 300);
    return id;
  };

  VigilSimulator.prototype.sendFollowUp = function (sid, text) {
    var self = this;
    this.apply({ type: 'prompt', sessionId: sid, prompt: text || '继续完善代码并补充测试', ts: Date.now() });
    var p = this.profileFor(sid);
    setTimeout(function () {
      var f = p.steps[0] && p.steps[0][0] === 'Edit' ? p.steps[0] : null;
      var editInput = f ? clone(f[1]) : {
        file_path: 'src/refined.ts',
        old_string: 'export const handling = "default";',
        new_string: 'export const handling = "reviewed"; // ' + String(text || '').slice(0, 30)
      };
      self.apply({ type: 'pre_tool', sessionId: sid, tool: 'Edit', input: editInput, ts: Date.now() });
      self.apply({ type: 'post_tool', sessionId: sid, tool: 'Edit', input: editInput, response: { ok: true }, ok: true, ts: Date.now() });
      setTimeout(function () {
        self.apply({ type: 'stop', sessionId: sid, summary: '已按你的反馈「' + String(text || '').slice(0, 28) + '」完成调整，Diff 已更新', ts: Date.now() });
      }, 700);
    }, 450);
  };

  VigilSimulator.prototype.approve = function (sid) {
    delete this.holdUntil[sid];
    var s = this.state.sessions[sid];
    if (!s || !s.permission) return;
    var pInfo = s.permission;
    this.apply({ type: 'approval_decision', sessionId: sid, decision: 'approve', ts: Date.now() });
    var self = this;
    setTimeout(function () {
      if (pInfo.tool === 'Edit' || pInfo.tool === 'Write') {
        self.apply({ type: 'post_tool', sessionId: sid, tool: pInfo.tool, input: pInfo.input || {}, response: { ok: true }, ok: true, ts: Date.now() });
      } else {
        var cmd = pInfo.input && pInfo.input.command ? pInfo.input.command : 'npm test';
        self.apply({ type: 'pre_tool', sessionId: sid, tool: 'Bash', input: { command: cmd }, ts: Date.now() });
        self.apply({ type: 'post_tool', sessionId: sid, tool: 'Bash', input: { command: cmd }, response: { exitCode: 0 }, ok: true, ts: Date.now() });
      }
      if (s.customPlan) {
        self.state.sessions[sid].customPlan = false;
        self.fireStep(self.profileFor(sid), Date.now(), true);
        setTimeout(function () {
          self.apply({ type: 'stop', sessionId: sid, summary: '已按你的要求完成修改并通过测试，请查看代码审查 Diff', ts: Date.now() });
        }, 1100);
      }
    }, 420);
  };

  VigilSimulator.prototype.reject = function (sid, reason) {
    delete this.holdUntil[sid];
    var s = this.state.sessions[sid];
    if (!s) return;
    this.apply({ type: 'approval_decision', sessionId: sid, decision: 'deny', reason: reason || '', ts: Date.now() });
    var self = this;
    setTimeout(function () {
      self.fireStep(self.profileFor(sid), Date.now(), true);
    }, 700);
  };

  VigilSimulator.prototype.ackStuck = function (sid) {
    delete this.holdUntil[sid];
    this.apply({ type: 'ack_stuck', sessionId: sid, ts: Date.now() });
  };

  VigilSimulator.prototype.endSession = function (sid) {
    this.apply({ type: 'clear_session', sessionId: sid, ts: Date.now() });
  };

  VigilSimulator.prototype.sendPrompt = function (sid, text) {
    this.apply({ type: 'prompt', sessionId: sid, prompt: text || '继续完善代码并检查测试', ts: Date.now() });
    this.stepCursor[sid] = 1;
  };

  VigilSimulator.prototype.surge = function () {
    var busy = SM.listSessions(this.state).filter(function (s) { return s.status !== 'waiting'; }).slice(0, 3);
    var pool = [
      ['Bash', { command: 'git push origin HEAD' }],
      ['Edit', {
        file_path: 'package.json',
        old_string: '"version": "0.4.2",\n  "scripts": {',
        new_string: '"version": "0.5.0",\n  "scripts": {\n    "prepublishOnly": "npm run build",'
      }],
      ['Bash', { command: 'docker compose up -d --build' }]
    ];
    var self = this;
    busy.forEach(function (s, i) {
      var item = pool[i % pool.length];
      setTimeout(function () {
        self.apply({
          type: 'permission_request', sessionId: s.id, cwd: s.cwd, tool: item[0], input: clone(item[1]),
          message: 'Claude needs your permission to use ' + item[0], ts: Date.now()
        });
      }, i * 220);
    });
    return busy.length;
  };

  VigilSimulator.prototype.storm = function () {
    var target = SM.listSessions(this.state).filter(function (s) { return s.status !== 'waiting' && s.status !== 'stuck'; })[0]
      || SM.listSessions(this.state)[0];
    if (!target) return;
    var self = this;
    var input = { command: 'npm run test:unit -- --shard=1' };
    this.holdUntil[target.id] = Date.now() + 30000;
    this.apply({ type: 'prompt', sessionId: target.id, prompt: '修复分片 1 失败的单元测试', ts: Date.now() });
    for (var i = 0; i < 3; i++) {
      (function (k) {
        setTimeout(function () {
          self.apply({ type: 'pre_tool', sessionId: target.id, tool: 'Bash', input: input, ts: Date.now() });
          self.apply({
            type: 'post_tool', sessionId: target.id, tool: 'Bash', input: input,
            response: { exitCode: 1, stderr: 'FAIL tests/shard-1.spec.ts: AssertionError' },
            ok: false, ts: Date.now()
          });
        }, k * 450);
      })(i);
    }
  };

  VigilSimulator.prototype.contextSpike = function () {
    var target = SM.listSessions(this.state).filter(function (s) { return s.status === 'working'; })[0]
      || SM.listSessions(this.state)[0];
    if (!target) return;
    this.apply({
      type: 'post_tool', sessionId: target.id, tool: 'Read',
      input: { file_path: 'logs/full-trace-dump.log' }, response: { exitCode: 0 },
      contextUsedPct: 88.4, ts: Date.now()
    });
  };

  VigilSimulator.prototype.completeAll = function () {
    var now = Date.now();
    var self = this;
    SM.listSessions(this.state).forEach(function (s) {
      if (s.status === 'working' || s.status === 'waiting' || s.status === 'stuck') {
        self.apply({ type: 'stop', sessionId: s.id, summary: '本轮任务已完成，等待你的验收与合并', ts: now });
      }
    });
  };

  root.VigilSimulator = VigilSimulator;
})(typeof self !== 'undefined' ? self : this);
