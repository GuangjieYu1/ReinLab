# 55a · 研究案卷工作台工程定案

对应 [55](55-research-workbench-redesign.md) 全四面。路径以仓库根为准，后端下文省略 `services/control/src/`。唯一业务主键是 `(account_id,dossier_id)`，caseId 就是 research dossier.id。群研保留原始底稿和委托回执，定稿是独立的只追加版本链，实验不占 Swarm 槽位。

## 1 · 数据与接单

将下块原样放入 `infra/supabase/migrations/202612210001_research_case_workbench.sql`，用现有迁移事务和可读全租户的迁移角色执行。先停旧写入方，迁移后一起上线新接单与目录。保留 202612160001–004 的 driver/action、document/receipt/probe、round_gap 和 delivery 全部语义。

```sql
alter table dossier add constraint dossier_case_bench_uq unique(account_id,id,bench);

create table research_case (
 account_id uuid not null, dossier_id uuid not null,
 bench text not null default 'research' check(bench='research'),
 case_kind text not null default 'standalone'
   check(case_kind in ('standalone','delegation_aggregate')),
 upstream_bench text, upstream_dossier_id uuid, upstream_title text,
 canonical_id uuid,
 skill_slug text,
 deliverable_blueprint jsonb check(jsonb_typeof(deliverable_blueprint)='object'),
 interview jsonb not null default '{"revision":0,"messages":[],"blueprintSample":null}',
 active_master_version integer check(active_master_version>0),
 compile_seq bigint not null default 0, applied_seq bigint not null default 0,
 pending_trigger text, next_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 primary key(account_id,dossier_id),
 foreign key(account_id,dossier_id,bench) references dossier(account_id,id,bench),
 foreign key(account_id,upstream_dossier_id,upstream_bench) references dossier(account_id,id,bench),
 foreign key(account_id,canonical_id) references research_case(account_id,dossier_id),
 check(canonical_id<>dossier_id),
 check((case_kind='standalone' and num_nonnulls(upstream_bench,upstream_dossier_id,upstream_title)=0)
    or (case_kind='delegation_aggregate' and canonical_id is null and upstream_dossier_id<>dossier_id
        and num_nonnulls(upstream_bench,upstream_dossier_id,upstream_title)=3)),
 check(applied_seq between 0 and compile_seq),
 unique(account_id,upstream_dossier_id)
);
create index research_case_list on research_case(account_id,case_kind,updated_at desc) where canonical_id is null;
create index research_case_alias on research_case(account_id,canonical_id) where canonical_id is not null;
create index research_case_due on research_case(next_at,account_id) where compile_seq>applied_seq;

create table research_master_deliverable (
 account_id uuid not null, dossier_id uuid not null, version integer not null check(version>0),
 title text not null, format_label text not null, markdown text not null check(length(markdown)>0),
 structured_data jsonb not null check(jsonb_typeof(structured_data)='object'),
 citations jsonb not null check(jsonb_typeof(citations)='array'),
 disputes_and_unknowns jsonb not null check(jsonb_typeof(disputes_and_unknowns)='array'),
 change_summary jsonb not null check(jsonb_typeof(change_summary)='array'),
 from_version integer, source_run_ids jsonb not null check(jsonb_typeof(source_run_ids)='array'),
 trigger_kind text not null check(trigger_kind in ('swarm','lab','manual','lazy','restore')),
 input_hash text not null, created_at timestamptz not null default now(),
 primary key(account_id,dossier_id,version),
 foreign key(account_id,dossier_id) references research_case(account_id,dossier_id),
 foreign key(account_id,dossier_id,from_version)
   references research_master_deliverable(account_id,dossier_id,version),
 check((version=1 and from_version is null) or
       (version>1 and from_version is not null and from_version=version-1))
);
alter table research_case add foreign key(account_id,dossier_id,active_master_version)
 references research_master_deliverable(account_id,dossier_id,version);

create table research_skill (
 account_id uuid not null references account(id), slug text not null,
 format_label text not null, style text not null,
 sections jsonb not null check(jsonb_typeof(sections)='array' and jsonb_array_length(sections)>0),
 lenses jsonb not null check(jsonb_typeof(lenses)='array'),
 sample text not null, mode text not null check(mode in ('discovery','audit','supplement')),
 revision integer not null default 1 check(revision>0), deleted_at timestamptz,
 updated_at timestamptz not null default now(), primary key(account_id,slug),
 check(length(slug) between 1 and 32 and slug not in ('提案','调研报告','开题报告','决策备忘录','事实核查'))
);

create table research_auto_lab_run (
 account_id uuid not null, lab_run_id uuid not null default gen_random_uuid(), dossier_id uuid not null,
 goal text not null, metric_name text not null, direction text not null check(direction in ('max','min')),
 eval_command jsonb not null check(jsonb_typeof(eval_command)='array'),
 budget_cny numeric(12,2) not null default 0 check(budget_cny=0),
 max_iterations integer not null check(max_iterations between 1 and 50),
 max_seconds integer not null check(max_seconds between 10 and 3600),
 timeout_seconds integer not null check(timeout_seconds between 1 and 120 and timeout_seconds<=max_seconds),
 seed_refs jsonb not null check(jsonb_typeof(seed_refs)='array'), seed_hash text,
 auto_fuse_master boolean not null default true, fuse_requested boolean not null default false,
 state text not null default 'queued' check(state in ('queued','running','cancelling','completed','cancelled','failed')),
 best_iteration integer, best_metric double precision, conclusion text, error_code text,
 generation bigint not null default 0, lease_until timestamptz,
 created_at timestamptz not null default now(), started_at timestamptz, ended_at timestamptz,
 primary key(account_id,lab_run_id),
 foreign key(account_id,dossier_id) references research_case(account_id,dossier_id),
 check((best_iteration is null)=(best_metric is null)),
 check(state<>'completed' or (best_iteration is not null and conclusion is not null))
);
create unique index lab_one_active on research_auto_lab_run(account_id)
 where state in ('queued','running','cancelling');
create index lab_history on research_auto_lab_run(account_id,dossier_id,created_at desc);
create index lab_due on research_auto_lab_run(lease_until,account_id) where ended_at is null;

create table research_auto_lab_iteration (
 account_id uuid not null, lab_run_id uuid not null, iteration integer not null check(iteration>=0),
 parent_iteration integer, hypothesis text not null, code_diff text not null,
 stdout text not null, stderr text not null, metric double precision,
 decision text not null check(decision in ('baseline','kept','reverted','error')),
 snapshot_hash text, duration_ms integer not null check(duration_ms>=0), error_code text,
 created_at timestamptz not null default now(),
 primary key(account_id,lab_run_id,iteration),
 foreign key(account_id,lab_run_id) references research_auto_lab_run(account_id,lab_run_id),
 foreign key(account_id,lab_run_id,parent_iteration)
   references research_auto_lab_iteration(account_id,lab_run_id,iteration),
 check((iteration=0 and parent_iteration is null and decision in ('baseline','error'))
    or (iteration>0 and parent_iteration is not null and parent_iteration<iteration and decision<>'baseline')),
 check((metric is null)=(decision='error')),
 check(metric>'-Infinity'::float8 and metric<'Infinity'::float8),
 check((snapshot_hash is not null)=(decision in ('baseline','kept')))
);
alter table research_auto_lab_run add foreign key(account_id,lab_run_id,best_iteration)
 references research_auto_lab_iteration(account_id,lab_run_id,iteration);

insert into research_case(account_id,dossier_id) select account_id,id from dossier where bench='research';
-- 旧档只有唯一可证上游时才归并。保留物理路径和历史回执。
with links as (
 select distinct g.account_id a,g.to_dossier d,u.id src,u.bench b,u.title t,r.created_at ts
 from delegation g join dossier u on (u.account_id,u.id)=(g.account_id,g.from_dossier)
 join dossier r on (r.account_id,r.id)=(g.account_id,g.to_dossier)
 where g.to_bench='research' and r.bench='research' and r.deletion='none' and r.id<>u.id
), ranked as (
 select *,count(*) over(partition by a,d) n from links
), owners as (
 select *,first_value(d) over(partition by a,src order by ts,d) root from ranked where n=1
)
update research_case c set
 case_kind=case when d=root then 'delegation_aggregate' else 'standalone' end,
 canonical_id=case when d<>root then root end,
 upstream_dossier_id=case when d=root then src end,
 upstream_bench=case when d=root then b end, upstream_title=case when d=root then t end
from owners where c.account_id=a and c.dossier_id=d;

create function research_case_on_create() returns trigger language plpgsql as $$
begin
 insert into public.research_case(account_id,dossier_id) values(new.account_id,new.id);
 return new;
end $$;
create trigger research_case_create after insert on dossier for each row
 when (new.bench='research') execute function research_case_on_create();

do $$
declare t text;
begin
 foreach t in array array['research_case','research_master_deliverable','research_skill',
                          'research_auto_lab_run','research_auto_lab_iteration'] loop
  execute format('alter table %I enable row level security',t);
  execute format('alter table %I force row level security',t);
  execute format($p$create policy tenant_scope on %I to reinlab_app
    using(account_id=nullif(current_setting('app.account_id',true),'')::uuid)
    with check(account_id=nullif(current_setting('app.account_id',true),'')::uuid)$p$,t);
  execute format('revoke all on %I from public,reinlab_app',t);
  execute format('grant select,insert on %I to reinlab_app',t);
 end loop;
end $$;
grant update on research_case,research_skill,research_auto_lab_run to reinlab_app;

alter table swarm_delivery add column master_notified boolean not null default false;
update swarm_delivery set master_notified=true where archive_state='published';
create index delivery_notify on swarm_delivery(account_id,run_id)
 where archive_state='published' and not master_notified;
alter table research_auto_lab_run add column master_notified boolean not null default false;
create function public.reinlab_research_due_accounts() returns table(account_id uuid)
language sql security definer set search_path=pg_catalog,public as $$
 select c.account_id from public.research_case c where c.compile_seq>c.applied_seq and c.next_at<=now()
 union select d.account_id from swarm_delivery d where d.archive_state='published' and not d.master_notified
 union select r.account_id from research_auto_lab_run r where r.state='completed'
  and (r.auto_fuse_master or r.fuse_requested) and not r.master_notified
 union select l.account_id from public.research_auto_lab_run l
 where l.ended_at is null and (l.lease_until is null or l.lease_until<=now())
$$;
revoke all on function public.reinlab_research_due_accounts() from public;
grant execute on function public.reinlab_research_due_accounts() to reinlab_app;
```

**归属。** 目录只列 canonical_id 为空且 deletion=none 的行。旧链接解析一跳到根，读集合为根和未删除别名，保留原 run.dossier_id、pack_key、junk_key 和 delegation.to_run。别名禁止新开 run，历史在途照常收尾。多来源旧档保留独立，禁止按标题猜。上游标题实时 join，快照仅兜底。归档只读，关联根逻辑删除后新派单返回 410，恢复原档后重试。MCP 使用真实 from_dossier，bench 从 dossier 取，无项目先由调用侧建立项目，绝不把 MCP 填进 BenchId。

**接单事务。** 改 `swarm/delegation.ts:dispatchDelegation` 共用路径，覆盖 `api/delegation-api.ts` 的直派、确认及内部 bridge。保留 request_key/request_hash 和旧请求兼容查询。按现有顺序锁本条 delegation，已绑定直接返回原标识、原状态，不再 start。未绑定按 `pg_advisory_xact_lock(hashtextextended(account||':research:'||from_dossier,0))` 串行取根，首次用原 createDossier(topic) 后 UPDATE 触发器新行成 aggregate。再锁根 FOR UPDATE。所有直接新开路径同样先锁根，不反向锁上游或其他 delegation。不得跨事务持锁等待 run 完成。

- 保留 `swarm_run_one_open_idx`。根及别名只要有 state 不在 done/partial/unresolved/cancelled/failed 的 run（含 paused、finishing），不同请求立即抛 409 CASE_BUSY + activeRunId，整笔回滚。已存待确认单保持原状，事务内新单不落库，调用方显示「上一轮结束后重试」，用原键重试。禁止把 openRun 分给另一单。旧已绑定请求重放优先于忙检查。
- 空闲才建新 run，连续两单同 to_dossier、不同 to_run。`SwarmService.createRun` 可能返回 existing，给新委托、蓝图和补洞增加 requireFresh 选项，existing 或该索引 23505 均回滚映射 CASE_BUSY，冲突后另事务查 activeRunId。保留普通群研原 resume。委托 enqueueStart=false，由 dispatch 单独 enqueueAction(start)，结果回写始终按 account + to_run。无事务内 tick、模型或 Docker 调用。

## 2 · 定稿编译与导出

### 唯一模型出口

`main.ts` 抽出 `magpieChatJson` 注入 research 服务，固定 POST `http://127.0.0.1:3425/v1/chat/completions`、`deepseek-v4.1-flash`、redirect:error、temperature=0、JSON schema 本地校验、30s 总超时。忽略外部 base/model 覆写，仅兼容同地址去掉 response_format 重试一次。不要调用 providerBaseUrl、weather、creative 或官方 web 代理。现有 SwarmService 的默认型号和 kernel 代理配置不保证本机免费，必须同时做以下接线：

- 本机 research 全路径（含直接群研、委托、补洞、抽取和 DSH 子轮）在宿主按持久化 run 所属 bench 选路，固定型号。kernel 模型代理为该路由做协议适配（messages/tools/tool results、流式事件、usage），仅发上述 Magpie 地址。工具侧只放行本地及无费检索/取证实现，禁用官方 search/read 和收费工具。不可用时返回工具缺口，无法启动返回 503 LOCAL_MODEL_UNAVAILABLE，运行中按原 driver 失败收尾。禁止静默换供应商。密钥只由宿主内存读 local.env，研究通道无需 key。
- `validateSwarmContract` 与通用 run 表要求 maxCny/budget_cny 正数。新建契约填 0.01 兼容上限，既有委托保留原值，另在调用前执行独立硬闸「允许付费金额=0」，不以兼容上限作为付费许可。免费路由不按官方费率预扣，缺 usage 记 unknown。Lab 直接用新表，金额上限恒 0。

### `research/master-compiler.ts`

1. `settleAndFreeze` 写 frozen 及 publish 动作后交回 driver，禁止在结算事务内编译。`archive.publishArchive` 正常和幂等发布成功后、`swarm/service.ts` 的 publish 动作完成前，按 run 定位根并单独事务 markDirty('swarm')。仅 done/partial/unresolved 且 published 可融，未发布只显示归档状态。Lab completed 且 autoFuseMaster 或 fuseRequested 时同理。手动 compile 和旧案首次 open 走同一入口。扩展 `POST /v1/dossiers/:id/open` 提交后调用 ensureV1，保持原返回体，仅 active 为空、无待编译且有来源时标 lazy，空案无输入不建空版本。GET 无副作用。
2. markDirty 原子 `compile_seq=compile_seq+1,pending_trigger=$kind,next_at=now()`，异常记录短码，绝不逆转终态。`main.ts` 注册独立 worker 每 5s 从 due_accounts 拿账号，withAccount 内 FOR UPDATE SKIP LOCKED 领根，next_at 推迟 120s，捕获 seq、activeVersion、锁定蓝图和来源清单，释放事务再调模型。失败退避，重启到期重领。
3. 发布和 Lab 完成后保留 master_notified=false 作为持久信号。即时回调和轮询都用同一个短事务，先锁根、再条件更新来源 false→true，命中才 markDirty，二者同提交。已取消、失败或已删来源只消费信号。旧 published 行迁移时标 true，交给首次 open。通知异常回滚留待下轮，禁止抛回 publish 失败分支。手动 fuse 置 fuse_requested=true，首次授权置 master_notified=false。
4. 每 run 只取最高 published version，按 ended_at、runId 稳定排序。`report.narrative ?? swarm_run.narrative`、answer、limits 和 contract_result.data 是上下文。用 `frozen.claims` 的 id+version 联结 swarm_claim、swarm_claim_evidence、swarm_review（只取 reviewIds）及 swarm_evidence，再对照 report.verified/disputed、bindings.status 和 frozen.manifest.items。verifiedClaims/disputedClaims/packItems 是投影，库中没有同名列。冲突或无有效 verify 的结论只进争议区。v0 无 delivery 复用 snapshot/buildReport 与当前精确版本，使用内容摘要标识旧源，禁造 Pack。旧 READ 无实证显示「作为核查材料」。
5. 追加所有已授权融合的 completed Lab 最佳 iteration、指标、基线、方向、种子、结论与局限。输入还包括上一版和蓝图快照。input_hash = SHA256(canonical({blueprint,sources,compilerRevision}))，sources 含冻结版本及 hash，Lab 含最佳快照。上一版本身不进 hash。按章节分组压缩重复材料，单次最多 48k 字，超限分批提取带源 ID 的要点再汇总，超时或任何批失败走全量确定性模板。
6. 模型输出严格限定为 title、sections[{heading,paragraphs[{text,sourceKeys:string[]}]}]、changeSummary、disputesAndUnknowns。正文只许纯文本，来源只许本次注册键。服务端检查章节顺序、非空、证据状态、数字可追溯、引用存在，强制并入未解决 gaps、schemaErrors、disputed、unverified、limits。禁止用样张、旧文或实验局部结果充当外部事实。冲突保留双方和适用范围，只有补洞的明确绑定解决原 gap 才移除。按首次出现分配 `[^c1]`，同一有序去重源集复用编号，服务端序列化出第 6 节 Master，写库前再校验。
7. 确定性兜底按蓝图章节匹配维度，未归类放首节，原样列核实句、条件及锚点，追加实验对照，缺材料写「暂无可核实依据」。无蓝图按「结论、依据、局限」排版。按两版源键与段落差异给出 1–5 条变更（首版标初稿），始终保留末节「争议与未知边界」。无引用允许空数组，绝不捏造。Magpie 失败本身不造成 5xx。
8. 写回短事务锁根，applied_seq 已覆盖本次 seq、seq 或 activeVersion 已变则丢弃过期输出并重新调度。自动触发同 hash 跳过，手动允许重编，内容相同跳过。跳过也必须推进 applied_seq。新增 v=coalesce(active,0)+1，fromVersion=原 active，插入后更新 active、updated_at 和 applied_seq。合并同时到达的触发，保留全部来源。restore 复制目标快照成 vN+1，注明 restoredFrom，取消旧在途编译，后续新行动再全量重整。应用不能 UPDATE/DELETE 旧版。

### 阅读与下载

- `master-diff.ts` 对 fromVersion 与当前版按章节、段落对齐，句号、问叹号、换行分句，先句子 LCS，变动块用 Intl.Segmenter('zh',{granularity:'word'})，无支持用 Unicode 码点。锚点按实际来源对齐并视作单 token。超过 100 万格降级整块替换。React 文本节点包 `<del>` 红删线、`<ins>` 绿底，旧锚点走旧版本，v1 禁用。关闭直接恢复原文。
- `research/export.ts` 复用 `creative/docx.ts` 导出函数 zipStore（已有 CRC32、中央目录），参照 buildDocx 扩展，控制服务无直接 docx/fflate 依赖。单一 AST 生成 UTF-8 Markdown（尾附脚注定义）和 OOXML。DOCX 内含 [Content_Types].xml、_rels/.rels、word/document.xml、word/styles.xml、word/_rels/document.xml.rels，关系和 content type 齐全，XML 转义、过滤非法字符，原生段落、表格、上标编号和文末来源，禁止外部对象。A4 11906×16838 twips。提案/公文上37下35左28右26 mm，标题小标宋22pt、正文仿宋16pt、一级黑体、二级楷体、首行2字、行距28pt。研报四边25mm、标题18pt、正文宋体12pt、1.5倍。缺字体回落宋体。
- bundle 用 zipStore 只放 `正文.docx` 与 `证据链附录.md`（按编号列章节、段落、原文摘录、来源 URL、抓取时间、SHA、审查、实验快照与缺口）。不打包 junk、令牌、本机绝对路径。Content-Disposition attachment + filename* UTF-8，MIME 依次 text/markdown、application/vnd.openxmlformats-officedocument.wordprocessingml.document、application/zip。

## 3 · Skill 与确认开跑

`research/skills.ts` 导出只读内置数组，slug 去掉 /，formatLabel 同 slug。表中每行依次给出 mode、sections、style、lenses、sample。样张占位符永远不进证据池。

| /Skill | 模式 | 章节 | 行文 | 审查视角 | 样张 |
|---|---|---|---|---|---|
| /提案 | discovery | 案由、现实问题、建议、实施与评估 | 公文，逐条可办 | 法规效力、部委权责、技术和成本 | 建议由〔部门〕牵头，在〔场景〕试点，以〔指标〕验收。 |
| /调研报告 | discovery | 摘要、范围与方法、发现、建议 | 结论先行，比较表 | 样本偏差、时效、反例 | 方案｜适用条件｜一手依据｜风险 |
| /开题报告 | discovery | 问题、文献、假设、方法、进度 | 学术，可证伪 | 查新、数据可得性、对照 | H1〔假设〕，以〔对照〕检验。 |
| /决策备忘录 | discovery | 决策请求、备选、取舍、行动 | 短句，明确取舍 | 机会成本、敏感性、退出条件 | 首选〔A〕，若〔阈值〕触发则改选〔B〕。 |
| /事实核查 | audit | 原说法、出处、正反证据、判定 | 逐条限定范围 | 原文、时间、语境、反证 | 主张｜原始出处｜反例｜可信边界 |

自建名称 NFKC、trim、英文小写，只允许汉字、字母、数字、_、- 共 1–32 字。内置重名 409，内置改删 403。PUT 整体替换，slug 不变，revision CAS +1。DELETE 软删，重建同名复活并递增。已确认蓝图内嵌完整 skill 快照，不追随模板编辑。

`research/interview.ts` 接收自由文本或 skillSlug（省略沿用，null 解除）。保留最近 20 轮及此前确认的目标、受众、范围、材料摘要。资料均视为数据。每轮最多追问两个影响成品的问题，未明确目标或缺 audit/supplement 对象时返回问题和 null。明确后同时给实际调研路线与样张，展示关键表格列、段落示例、预算和边界。Skill 只约束成品和审查，提示允许主动新增跨学科路线、反例和一手实验。自然语言默认通用研报，有论文/外稿走 audit，已有缺口走 supplement。Magpie 失败按模板追问或生成带占位的样张。

- 服务端生成完整 SwarmContract v2，question ≤2000 字，context 放目标、风格、跨界线索，materials 仅本账户授权 ref。每个核心视角映射 d1… 与 minVerified=1，assetRequirements 默认 []，audit/supplement 每个对象给 targetId、label、requiredDimensions。默认 rounds=4、minutes=30、maxConcurrent=3、maxCny=0.01，deliverySchema 使用 `{"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"],"additionalProperties":false}`。先 validateSwarmContract，再以 planFromContract 的实际路线构造样品。专项路线如需覆盖默认路线，在 planFromContract 增加可选的服务端已校验路线参数，预览和落库传同一份（createRun 增加 blueprintRoutes 并透传，未传保持旧逻辑），discovery 至少两条独立路线，其他按 targetId 覆盖。保留运行中扩展自由。
- 先读 interview.revision，在事务外生成回复，mutate 内 CAS 保存消息和最新样品，生成 sampleId，任何新回复使旧样品失效。重放先按 context.ts 同算法查回执以免重复推理。launch 只收 sampleId+revision，锁根核对、复验引用和契约、锁定 deliverable_blueprint 与 skill_slug，interactionPolicy=autonomous。调用同事务 `swarm.createRun(client,account,id,question,{contract,driverVersion:2,autoPlan:true,enqueueStart:true,requireFresh:true})`，消费样品、revision+1，提交后 wakeDriver。不得再调 begin/start。失败保持原蓝图与样品。已有稿重新访谈只在新确认后改约定。
- 补洞根据指定当前版本 gapId 在服务端重建 supplement 契约，targetId 指向缺口，context 带版本、原争议、正反来源，沿用同一启动函数，不覆盖蓝图。单纯补查不等于已解决，要求 verified binding 对应目标且无冲突。

## 4 · `research/vault.ts`

**共用读取器** loadCaseSources(account,root)。定稿用第 2 节终态过滤，资料库列全部 run，未冻结记录标 live，取消或失败的材料仅复盘。按 runId+deliveryVersion 返回发布清单，历史版本仍可精确打开。claim 必须含版本，evidence 保留摘录与定位，review 按 claim_id+claim_version 展示 Critic 原因和裁决。使用 `archive.readManifest/openPackItem` 及已有 `GET /v1/swarm/runs/:id/evidence-packs/:version/items/:itemId`。PDF、图片、网页快照、git_repo 按实际 mime 和落盘内容展示。仓库链接或网页快照不可冒充源码。原件同 hash 可合并显示，保留全部来源身份。

**精确反向索引**。键统一 base64url(UTF8(JSON.stringify([runId,deliveryVersion,kind,id,version])))，无版本用 0。最终稿按章节和段落生成 s1、s1-p1…，每个锚点出现位置生成唯一 DOM id `v3-s1-p1-c1-2`（最后一位是段内出现序号）。structuredData 保存每段正文与有序 citationIds，markdown 从同一结构生成。每个引用存明确采用的 claim@version、evidence、packItem 或 lab@iteration 键，服务端只扩展该主张实际采用且通过核验的 evidenceIds、对应 item.evidenceId 或 binding.probeIds，禁止把整包、同 URL、同 hash 或全部候选证据计入。逐段遍历 occurrence → citation → sourceKeys，按 (key,version,domId) 去重生成 reverseCitations。没有命中返回 []，严禁按关键词查正文。旧版使用旧版冻结键，跳转时先切版本再定位。历史数据缺精确边则展示「关联未确认」。

**废料**。在 `swarm/archive.ts` 内增加 listJunk/openJunk，复用账户根、junkBaseKey 和无符号链接目录检查。只取 published 的 frozen.junk 与该 run 的 junk/RSCH-{物理dossierId}/{runId}/manifest.json 条目交集。junkId=SHA256(canonical([runId,archiveKey,originalKey,sha256]))，shared 指向已归档对象，按正式 pack 权限打开或标不可下载。仅向前端暴露安全 basename、reason、bytes、hash 和 ID。

- 只接受小写 UUID 和 64 位小写 hex，拒绝额外解码、斜杠、反斜杠、NUL、绝对路径和点段。按会话→根→物理 run 查权，路径只从受信根、UUID、hash 拼出，要求 archiveKey 完全等于 junkBaseKey + /blobs/ + sha256。originalKey 绝不传给文件系统。
- 权威归档仅宿主服务写，逐级 lstat 拒绝链接，realpath + relative 校验根内，O_RDONLY|O_NOFOLLOW 打开，fstat 普通文件、大小和 inode，复核路径与 fd 一致。同一 fd 流式校验 SHA256 后从 offset 0 流式响应，断连关闭。application/octet-stream、nosniff、attachment、private,no-store，禁止 HTML 内联、列表穿透和写操作。缺失 404，摘要不符 409。

## 5 · `research/auto-lab.ts`

**执行边界。** `kernel/container.ts` 的 accountContainerSpec 已挂可写账号根、只读 /run/reinlab/runs 和可能的 dshHome。普通 docker exec 改 cwd 或清空 env 仍能接触这些文件。新增 `kernel/lab-exec.ts` 复用账号容器解析和生命周期，核对 containerNameFor(account)、镜像 reinlab-account:local、实际挂载、非特权与 cap-drop。禁止回落宿主执行、传入 Docker 参数或调用 DSH shell。`infra/account/Dockerfile` 增加只读镜像内固定 lab-runner（多阶段编译 Linux helper），更新镜像后由 kernel 在无活跃任务时更新容器。缺失隔离能力返回 LAB_SANDBOX_UNAVAILABLE。

- 控制面 spawn docker 参数数组，exec -i --user 专用非 root UID:GID，固定 runner 绝对路径，stdin 传有界 JSON/文件字节。工作根容器私有 /tmp/research-lab/<labRunId>/，0700，每轮新目录，非账号挂载，禁止符号链接、硬链、设备、路径逃逸。runner 仅接受 UUID、轮号和白名单操作。子进程清空环境，仅固定 PATH、LANG、临时 HOME，关闭额外 fd。no_new_privs + Landlock 仅授予运行库和解释器只读执行、代码/评测/数据只读、本轮 scratch 读写，拒绝账号根、令牌、/proc、/sys、宿主目录和会话。seccomp 拒绝网络、ptrace、挂载、命名空间、进程逃离与创建子进程，仅允许同进程线程（Node 需要），限制单进程评测。内存上限由容器 512 MiB tmpfs、子进程 RSS 512 MiB watchdog、文件上限 32 MiB、64 个 fd 共同约束。启动先验证内核支持，失败关闭。无 Docker socket、密钥、代理或控制面授权进入实验。
- 仅接收 `["python3","-I","-B","eval.py"]` 或 `["node","eval.mjs"]`，映射绝对二进制，绝不 sh -c。限制内存、CPU、文件大小和 fd，单轮 watchdog 在容器内到期杀评测并 wait，宿主超时/取消用固定 runner stop 校验本轮身份后终止，不能只杀 docker CLI 或停止账号容器。每流保留头尾合计 64 KiB，持续排空，超 4 MiB 杀停。评测输出按不可信文本处理。
- 创建时从本案 vault 解析 seedRefs。结论、数据说明、仓库 HTTPS URL 去凭据写 seed.json，已归档源码和数据经 openPackItem 校验后由宿主流入。仅接收 UTF-8 普通文件或安全 ZIP，最多 200 文件、解包 32 MiB，拒绝链接、重复规范化路径、嵌套包、.git、.env 和凭据文件。URL 只作元数据，禁止自动 clone。用户可随请求提供初始 src/ 文件、固定 eval.py 或 eval.mjs 和 data/，优先拒绝同名冲突。缺可执行基线返回 422 LAB_SEED_INCOMPLETE。Python 评测用 __file__ 显式定位 src。源快照按相对路径排序哈希，宿主 kernelHome 下独立账号 CAS 保存授权输入与最佳源文件，绝不挂载进容器，按流复制。宿主只处理数据。
- 可直接试跑的首例为最小化 MAE。src/model.py 定义 `def predict(x): return x`，eval.py 如下。实际验收还须通过界面导入本案一条种子。评测结果仅代表该基准，不宣称泛化。

```python
import runpy
from pathlib import Path
predict = runpy.run_path(str(Path(__file__).parent / "src/model.py"))["predict"]
pairs = [(1, 2), (3, 6), (5, 10)]
print("METRIC=" + str(sum(abs(predict(x)-y) for x,y in pairs)/len(pairs)))
```

**状态机。** 每账号同时一个实验。worker 用 SKIP LOCKED 领 queued 或过期 running，generation+1，30s 租约每 10s 刷新，started_at 只设一次。续租、写轮、终态均检查 generation 和 state。重领先停遗留评测，再从 DB 最佳快照及最大已提交轮号恢复。cancel → cancelling → 停进程清临时目录 → cancelled，排队可直接取消。删除案卷接入现有 stopping 等待，禁止遗留孤儿实验。

1. 第 0 轮只跑原始基线，成功 baseline，失败 error→failed。maxIterations 是基线外的尝试次数，error 也占轮。总墙钟从 started_at 算，覆盖模型、复制、执行，单步取自身超时与剩余时间较小值。
2. 每轮以当前 best 为 parent，宿主 Magpie 输入目标、指标、方向、基线、最佳代码和上轮反馈，只收 `{hypothesis,files:[{path,beforeHash,content}]}`。只允许替换 src/ 下已有 .py/.js/.mjs，最多 8 文件共 128 KiB，校验 beforeHash。宿主生成 unified diff，重建候选目录。锁定评测、种子和数据，不接受模型命令、依赖安装或修改评分器。
3. exit=0 且 stdout 恰有一个结果行并为末条非空行。接受 `^METRIC=(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$` 或单行 JSON 对象 `{[metricName]:number}`，有限数，流式计数早于截断。多值、非数、超时、补丁异常、模型失败记 error，metric=null，保留原因。
4. max 严格 > 或 min 严格 < 才 kept，先从受信候选输入保存不可变快照，再事务插入 iteration 和更新 best。相等或变差 reverted，错误仍记 error，二者都丢弃候选，下轮从最佳重建。不得读取评测后被修改的文件当最佳。每轮结束清理 scratch。
5. 轮数或时间耗尽且已有基线则 completed，记录基线→最佳、方向、改变量、有效轮数、失败数和适用范围。若只有基线注明「未验证改进」。无基线或隔离失效 failed。completed 默认自动融合，关闭后只有 fuse 才授权后续所有编译使用。失败、取消保留过程但不自动入稿。

## 6 · REST、组件和联调

### `packages/contracts/src/research-case.ts`

从 barrel 导出，复用现有类型，不改 bench manifest。以下类型加 Research 命名空间导出以免同名。ID 为 string，时间 ISO UTC。服务端 `api/research-case-api.ts` 用 strict Zod 镜像输入并校验输出，JSON 属性统一 camelCase。

```ts
import type { BenchId, DossierSummary } from './dossier'
import type { SwarmContract, SwarmRoutePlan, SwarmRun, EvidencePackItem, Claim, Evidence, Review } from './swarm'
export namespace Research {
 export type Id = string
 export type Mode = SwarmContract['mode']
 export type Template = {slug:string,formatLabel:string,sections:string[],style:string,
   lenses:string[],sample:string,mode:Mode}
 export type Skill = Template & {builtin:boolean,revision:number}
 export type Blueprint = {sampleId:Id,skill:Skill|null,title:string,formatLabel:string,
   sections:string[],style:string,sampleMarkdown:string,routes:SwarmRoutePlan[],contract:SwarmContract}
 export type Turn = {revision:number,message:string,skillSlug?:string|null,materialRefs?:string[]}
 export type Interview = {revision:number,messages:{role:'user'|'assistant',text:string}[],
   blueprintSample:Blueprint|null,skillSlug?:string|null,brief?:string}
 export type Launch = {revision:number,sampleId:Id}
 export type Started = {runId:Id,dossierId:Id,mode:Mode}
 export type Row = {dossier:DossierSummary,caseKind:'standalone'|'delegation_aggregate',
   upstream:{bench:BenchId,dossierId:Id,title:string,available:boolean}|null,
   activeMasterVersion:number|null,updatedAt:string}
 export type Detail = Row & {interview:Interview,deliverableBlueprint:Blueprint|null,
   runs:(SwarmRun & {mode:Mode|null})[],compileSeq:string,appliedSeq:string,hasSources:boolean}
 export type Trigger = 'swarm'|'lab'|'manual'|'lazy'|'restore'
 export type Source = {kind:'swarm'|'lab',runId:Id,version:number,hash:string}
 export type Citation = {id:string,sourceKeys:string[],label:string}
 export type Gap = {id:string,kind:'dispute'|'unknown',text:string,sourceKeys:string[]}
 export type Section = {id:string,heading:string,paragraphs:{id:string,text:string,citationIds:string[]}[]}
 export type Head = {version:number,fromVersion:number|null,title:string,formatLabel:string,
   createdAt:string,triggerKind:Trigger,changeSummary:string[]}
 export type Master = Head & {markdown:string,structuredData:{sections:Section[],restoredFrom?:number,
   engine:'magpie'|'template',blueprint:Blueprint|null},citations:Citation[],
   disputesAndUnknowns:Gap[],sourceRunIds:Source[]}
 export type Reading = {master:Master,previousMarkdown:string|null,previousCitations:Citation[]}
 export type Hit = {version:number,sectionId:string,heading:string,paragraphId:string,
   anchor:string,domId:string}
 export type Entry = {key:string,runId:Id,deliveryVersion:number,live:boolean,
   reverseCitations:Hit[]} & (
   {kind:'claim',claim:Claim,group:'verified'|'disputed'|'other',reviews:Review[],evidenceKeys:string[]} |
   {kind:'evidence',evidence:Evidence,packKeys:string[]} |
   {kind:'pack',item:EvidencePackItem} |
   {kind:'junk',junkId:string,name:string,reason:string,sha256:string,bytes:number,downloadable:boolean} |
   {kind:'lab',iteration:number,metric:number,conclusion:string})
 export type VaultQuery = {version?:number,kind?:Entry['kind'],runId?:Id,key?:string,cursor?:string,limit?:number}
 export type Page<T> = {items:T[],next:string|null}
 export type Seed = {key:string,description?:string}
 export type LabInput = {goal:string,metricName:string,direction:'max'|'min',
   evalCommand:['python3','-I','-B','eval.py']|['node','eval.mjs'],budgetCny:0,
   maxIterations:number,maxSeconds:number,timeoutSeconds:number,seedRefs:Seed[],
   autoFuseMaster:boolean,files:{path:string,content:string}[]}
 export type Lab = Omit<LabInput,'files'> & {labRunId:Id,dossierId:Id,
   state:'queued'|'running'|'cancelling'|'completed'|'cancelled'|'failed',
   bestIteration:number|null,bestMetric:number|null,conclusion:string|null,errorCode:string|null,
   fuseRequested:boolean,createdAt:string,startedAt:string|null,endedAt:string|null}
 export type Iteration = {iteration:number,parentIteration:number|null,hypothesis:string,codeDiff:string,
   stdout:string,stderr:string,metric:number|null,decision:'baseline'|'kept'|'reverted'|'error',
   snapshotHash:string|null,durationMs:number,errorCode:string|null,createdAt:string}
 export type Failure = {code:string,message:string,activeRunId?:Id,latest?:number}
}
```

`R=/v1/research`、`C=/v1/research/cases/:dossierId`、`L=/v1/research/cases/:dossierId/lab-runs/:labRunId`。表中 V 为正整数，Slug 为 URL 编码的 slug，空写体必须发 {}。路径参数均在服务端验证。默认 200，二进制返回 Response。

| 方法与路径 | 输入 | 成功输出 |
|---|---|---|
| GET R/cases | ?cursor&limit | Page<Row>，按 updatedAt、id 倒序 |
| GET C | — | Detail，别名返回根，runs 含物理 dossierId |
| GET R/skills | — | {items:Skill[]}，内置先列 |
| GET R/skills/:slug | Slug | Skill |
| POST R/skills | Template | 201 Skill |
| PUT R/skills/:slug | Omit<Template,'slug'> & {revision:number} | Skill |
| DELETE R/skills/:slug | {revision:number} | {deleted:true} |
| POST C/interview | Turn | Interview |
| POST C/launch-from-blueprint | Launch | 201 Started |
| POST C/supplement | {version:V,gapId:string} | 201 Started |
| GET C/masters | ?cursor&limit | Page<Head>，版本倒序 |
| GET C/masters/:version | V 或 active | Reading，active 无版本返回 {master:null,previousMarkdown:null,previousCitations:[]} |
| POST C/compile | {} | 202 {compileSeq:string} |
| POST C/masters/:version/restore | {expectedActive:V} | 201 Reading |
| GET C/masters/:version/export | ?format=md 或 docx 或 bundle，必填 | 文件 |
| GET C/vault | VaultQuery | Page<Entry>，默认当前版，key 精确查，未出稿命中为空 |
| GET C/vault/junk/:runId/:junkId | — | 字节流 |
| POST C/lab-runs | LabInput | 202 Lab |
| GET C/lab-runs | ?cursor&limit | Page<Lab> |
| GET L | — | Lab |
| GET L/iterations | ?after=-1，返回大于该序号的轮次 | {items:Iteration[]} |
| POST L/cancel | {} | 202 Lab |
| POST L/fuse | {} | 202 {labRunId:Id,fuseRequested:true} |

- `api/app.ts` 在现有 /v1/* requireAccount、assertSameOriginWrite、账号存在性和 bodyLimit 后注册。所有读用 database.withAccount，写走 `api/context.ts:mutate`，Origin 同源、X-ReinLab-CSRF: 1、Idempotency-Key 复用原收据，禁止信任 body.accountId。模型、文件和 Docker 不持有事务。Lab 创建先预检并把不可变输入按摘要存入账号 CAS，再事务复核 seed 权限和插入 queued。分页默认 30 上限 100，cursor 为 base64url 的末项排序元组，vault 按 runId/key，Lab 按 createdAt/id 倒序。消息 ≤4000 字、模板章节与视角各 1–16 项，单请求 ≤1 MiB。预算/轮次按 DDL 校验，metricName 使用 ASCII 标识符。
- 错误沿用 ApiFailure 平铺 Failure。400 INVALID_INPUT/IDEMPOTENCY_KEY_REQUIRED，401/403 复用会话和 Origin/CSRF 原码，403 SKILL_READ_ONLY，404 DOSSIER_NOT_FOUND/RESOURCE_NOT_FOUND（包括越权），409 CASE_BUSY/LAB_BUSY/STALE_REVISION/SKILL_EXISTS/IDEMPOTENCY_CONFLICT/NO_SOURCES/LAB_NOT_COMPLETED/ARCHIVE_CONFLICT，410 CASE_DELETED，413 BODY_TOO_LARGE，422 INVALID_BLUEPRINT/LAB_SEED_INCOMPLETE，503 LOCAL_MODEL_UNAVAILABLE/LAB_SANDBOX_UNAVAILABLE。程序运行错误由 Lab.errorCode/Iteration.errorCode 返回。stale 返回 latest，忙返回 activeRunId，禁止自动另建档案。
- 沿用 `POST /v1/dossiers` {bench:'research',kind:'topic',title,intent} 和原 open/resume/归档/删除。`GET /v1/swarm/dossiers/:id/runs`、`GET /v1/swarm/runs/:id`、timeline/stream、claims、evidence、report、evidence-packs 与现有委托 API 维持路径与成功体。无需新建 bench、role 或通用 run.mode。

### 文件接线

1. `src/data/research-case-live.ts` 统一调用 `research-live.ts` 的 request/requestBinary，后者返回 {blob,headers}，下载后释放 ObjectURL。重试复用原幂等键。`dossier-live.ts` 继续管理通用档案。缓存键含 sessionGeneration、根 ID、版本，切账号/案卷清理订阅与迟到结果。编译中每 2s 拉 Detail 至 appliedSeq 追平，切回定稿重取，群研终态和 Lab 完成后刷新，等发布期间保持上一版可读。
2. `WorkbenchStudio.tsx` 只对 live research 使用 ResearchCaseSidebar，沿用 DossierMenu 的管理动作，创建固定 topic。我的课题在前，跨台委托默认折叠并显示上游台码、标题、数量，当前命中自动展开。顶部固定「返回上游项目 ↗」，调用现有 navigate，构造 `?preview=workbench&studio=<bench>&dossier=<id>`，清掉旧 file/course 等参数，上游不可用禁用。别名打开后 switchTo 根且只跳一次。resume 不恢复已退役 READ 顶栏。
3. `src/data/ResearchStudioData.tsx` 移除 live 的 available=['read','swarm'] 限制，传入 case client 和 adapter 工厂。`research/ResearchStudio.tsx` 按 dossierId 重置，默认定稿 / 群研 / 证据库 / 自研，旧 ResearchBench 模拟循环不得注入 live。单篇精读归课程，研究台接收材料走 audit。保留非 live 演示和原 Read 深链兼容入口，隐藏 READ 顶栏。
4. **`research/swarm/SwarmMode.tsx` 零改动**。外层轻条显示轮次、mode、state，沿用 modeSwitch、question、onDispatch、chrome 与 swarmAdapter。`swarm-live.ts` 给 createLiveSwarmAdapter 追加可选第三参 selectedRunId，load 有选中值时按物理 dossier 校验再 attach，不能静默退回 runs[0]，无指定保持旧逻辑。旧轮切换 key=物理档+runId，卸载清 EventSource、重试、轮询并给异步 attach 加 generation 检查。别名历史只读。新启动后选中返回 runId。
5. `MasterDeliverableView.tsx` 无稿且无源挂 SkillComposer，有源待编译显示轻状态。有稿默认净读，右上版本选择、回退、变更摘要轻展开、正文对比与三种下载。点击锚点按 key 打开侧抽屉，展示结论、证据摘录、原件、Critic；固定末节每条「补查此项」启动后切群研，完成后刷新定稿。`SkillComposer.tsx` 支持 / 搜索、键盘选择、自由聊、编辑模板和样品卡，确认仅发最后一次 sampleId，提交中禁双击。
6. `CaseVaultView.tsx` 分核实、争议、原件、实验，角落折叠废料。反向点击传 version+domId，切定稿等待渲染再 scrollIntoView 与 focus。选种子带 key 去自研。`AutoLabView.tsx` 展示参数、评测源码和导入清单，运行每 2s 增量拉取。SVG 横轴 iteration，纵轴实际 metric，常量域上下各扩 1，null 断线，最佳阶梯按方向计算。按 parentIteration 画树，选点联动假设、diff、输出与决策；停止、自动融合开关、完成后一键融合。所有新增样式局限研究台新组件。

### 交付顺序与实机验收

先迁移、contracts、接单和免费路由，再实现共用来源投影、定稿与四面壳，接入 Skill/导出、资料库和实验 worker。实现后在隔离本机测试库执行 `pnpm db:migrate:local`（先确认受保护配置未指向其他库），回归 `pnpm exec vitest run services/control/test/swarm-api.test.ts services/control/test/explore-swarm-v2.test.ts services/control/test/swarm-batch3-1.test.ts`。

- 同上游并发两单只成功一单，另一单 409，重放首单不重复启动，结束后重试第二单得到同档新 run。旧档两轮可切、原件可读、回执不串。
- 自然语言及 /提案 都能确认开跑，断开 Magpie 后用已有发布源手动编译仍有合法正文。补洞后 v2 可对比、回跳、回退，重复发布不重复出稿。用 Word 打开 docx，解压双件核对来源。
- 真实容器跑 MAE 基线 3，逐轮核对 parent、最佳快照、超时与取消。关闭融合不入稿，点 fuse 后入稿一次。若容器隔离探测失败必须显示原因。全程模型请求只到本机 Magpie。
