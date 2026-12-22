import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAccountTools } from "@/tools/account";
import { registerAdTools } from "@/tools/ads";
import { registerAdSetTools } from "@/tools/adsets";
import { registerAudienceTools } from "@/tools/audiences";
import { registerBusinessTools } from "@/tools/business";
import { registerCampaignTools } from "@/tools/campaigns";
import { registerCapiTools } from "@/tools/capi";
import { registerCatalogTools } from "@/tools/catalogs";
import { registerConversionTools } from "@/tools/conversions";
import { registerCreativeTools } from "@/tools/creatives";
import { registerEngagementTools } from "@/tools/engagement";
import { registerInsightsTools } from "@/tools/insights";
import { registerLeadTools } from "@/tools/leads";
import { registerMediaTools } from "@/tools/media";
import { registerRawTools } from "@/tools/raw";
import { registerRuleTools } from "@/tools/rules";
import { registerTargetingTools } from "@/tools/targeting";
import { registerValueRuleTools } from "@/tools/value-rules";

/**
 * Tool registration barrel.
 *
 * Tier 4 scope per docs/SPEC.md §3 — implementations land per release (see §10).
 */
export function registerAllTools(server: McpServer): void {
  registerRawTools(server);
  registerInsightsTools(server);
  registerCampaignTools(server);
  registerAdSetTools(server);
  registerAdTools(server);
  registerMediaTools(server);
  registerCreativeTools(server);
  registerAudienceTools(server);
  registerTargetingTools(server);
  registerCapiTools(server);
  registerConversionTools(server);
  registerLeadTools(server);
  registerCatalogTools(server);
  registerEngagementTools(server);
  registerBusinessTools(server);
  registerAccountTools(server);
  registerRuleTools(server);
  registerValueRuleTools(server);
}
