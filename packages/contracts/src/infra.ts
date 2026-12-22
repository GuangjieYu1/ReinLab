import { z } from "zod";
const t=z.string().min(1), n=z.number().int().nonnegative(), at=z.string().datetime();
export const DepId=z.enum(["colima_docker","supabase","account_image","node","gateway","magpie_external","mcp_research",
 "openmaic","kimodo","mesh2motion","cv_venv","blender","chrome_cdp","ffmpeg","yt_dlp","gallery_dl","pdftotext"]);
export const DepAction=z.enum(["start","stop","restart","recheck","logs","rebuild"]);
export const DepConfig=z.object({path:t.max(4096).optional(),port:n.min(1).max(65535).optional(),enabled:z.boolean().optional()}).strict();
export const DepStatus=z.enum(["ready","degraded","stopped","missing","not_applicable","error"]);
export const BaselineEntry=z.object({id:DepId,repoUrl:z.string().url().nullable(),pinnedRef:t.nullable(),
 detectedVersion:t.nullable(),resolvedPath:t.nullable(),status:DepStatus,workbenches:z.array(t),smokeCheckHint:t}).strict();
export const InfraBaseline=z.object({schemaVersion:z.literal(1),generatedAt:at,dependencies:z.array(BaselineEntry)}).strict();
export const Dependency=BaselineEntry.extend({layer:z.enum(["core","gateway","oss_engines","sensing"]),
 checkedAt:at,bytes:n.nullable(),detail:t.nullable(),repairHint:t.nullable(),actions:z.array(DepAction),config:DepConfig});
export const Dependencies=z.object({dependencies:z.array(Dependency)}).strict();
export const ActionInput=z.object({action:DepAction}).strict();
export const InfraLogs=z.object({id:DepId,lines:z.array(z.string()).max(200)}).strict();
export const ActionResult=z.object({id:DepId,state:z.enum(["done","running"]),logs:InfraLogs.optional()}).strict();
export const IntegrationId=z.enum(["amap","ark","tos","hf","secrets","chrome_cdp","opencli","mcp_research"]);
export const Integration=z.object({id:IntegrationId,status:DepStatus,detail:t.nullable(),
 keys:z.array(z.object({name:t,configured:z.boolean(),hint:t.nullable()}).strict()),
 snippets:z.object({codex:t,claude:t,antigravity:t}).strict().optional()}).strict();
export const Integrations=z.object({items:z.array(Integration)}).strict();
export const StorageView=z.object({cwd:t,mode:z.enum(["local_mac","headless_server"]),dbPort:n,accountId:z.string().uuid(),
 directories:z.array(z.object({id:t,path:t,bytes:n.nullable(),cleanable:z.boolean()}).strict())}).strict();
export const CleanInput=z.object({kind:z.enum(["completed_temp","completed_preview"]),confirm:z.literal(true)}).strict();
export const CleanResult=z.object({files:n,bytes:n,skipped:n}).strict();
export type DepId = z.infer<typeof DepId>;
export type DepAction = z.infer<typeof DepAction>;
export type DepConfig = z.infer<typeof DepConfig>;
export type DepStatus = z.infer<typeof DepStatus>;
export type BaselineEntry = z.infer<typeof BaselineEntry>;
export type InfraBaseline = z.infer<typeof InfraBaseline>;
export type Dependency = z.infer<typeof Dependency>;
export type Dependencies = z.infer<typeof Dependencies>;
export type ActionInput = z.infer<typeof ActionInput>;
export type InfraLogs = z.infer<typeof InfraLogs>;
export type ActionResult = z.infer<typeof ActionResult>;
export type IntegrationId = z.infer<typeof IntegrationId>;
export type Integration = z.infer<typeof Integration>;
export type Integrations = z.infer<typeof Integrations>;
export type StorageView = z.infer<typeof StorageView>;
export type CleanInput = z.infer<typeof CleanInput>;
export type CleanResult = z.infer<typeof CleanResult>;
