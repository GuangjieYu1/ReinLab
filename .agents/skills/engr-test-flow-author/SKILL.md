---
name: engr-test-flow-author
description: 根据当前 ENGR 项目页面和用户对话创建、试跑并留存验收测试卡。用户在 04 验收或主控对话中用自然语言描述测试流程，智能体确认计划后在受控页面实机试跑一遍，用户确认后留存为正式回归测试卡片。
---

# ENGR 对话式测试流程创建与留存 Skill

## 工作流程
1. **读取真实上下文**：读取当前项目的变更、已绑定受控页面（`verifySurfaces`）和真实路由目录，先澄清用户想验证的目标、入口页面和关键预期。
2. **输出待确认草案（`FlowDraft` JSON）**：生成包含标题（`title`）、目标（`goal`）、入口页（`surfaceId` / `targetRoute`）、1～10 个有序交互与断言步骤（`planSteps[]`）以及总预期（`expected`）的结构化计划，等待用户确认或继续对话修订。
3. **受控实机试跑**：用户确认计划后，构造隔离临时试跑卡（`DRAFT-<trialId>`），复用 ENGR 04 受控 iframe 的 `Observe-Think-Act` 执行器与橙色聚光灯真实跑完一遍，逐步回显轨迹与断言结果（绝不污染正式测试卡列表）。
4. **修订与重跑**：若试跑不理想或用户补充修改步骤，递增 `revision` 并使旧试跑结果立即失效，必须重新试跑通过。
5. **用户确认留存**：仅当最新 `revision` 的实机试跑终判通过（`status === 'passed'`）且用户明确点击/确认留存后，调用 `save` 原子写入正式 `verify-cases.json`（标记 `source: 'skill_authored'`，保存 `planSteps` 与 `verifiedTrajectory`），供后续一键单跑或批量回归。

## 强约束
- 严禁虚构不存在的页面、元素、接口返回或验证轨迹。
- 严禁直接篡改 `verify-cases.json`，严禁代替用户点击确认留存。
- 严禁生成任意执行脚本，严禁将密码、令牌或敏感凭据硬编码进草案或测试卡。
- 草案确认后必须经 `compileVerifyPlan()` 编译并冻结为声明式 `VerifyPlan`（含 `planHash`、`effect: read|write` 与确定性断言 `assertions[]`），执行期间模型不得自行弱化或删除预期断言。
- 试跑失败时，清晰报告失败步骤号、确定性断言结果、细粒度故障分类与观察到的真实页面状态。
