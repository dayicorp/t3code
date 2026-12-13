// The upstream logic the relay runs. Every import of upstream source goes through this file,
// so a change upstream surfaces here and in the type check, not scattered across the relay.

export {
  projectThreadAwarenessV2,
  subagentAwaitsUser,
  type AgentAwarenessState,
  type ProjectThreadAwarenessV2Input,
  type SubagentRequestAwareness,
} from "@t3tools/shared/agentAwareness";

export {
  isListedThreadLineage,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";

export {
  RelayAgentActivityState,
  RelayDeviceRegistrationRequest,
  RelayLiveActivityRegistrationRequest,
  type RelayAgentActivityAggregateRow,
  type RelayAgentActivityAggregateState,
  type RelayAgentAwarenessPreferences,
} from "@t3tools/contracts/relay";

export {
  makeAggregateState,
  statusForPhase,
  TERMINAL_AGENT_ACTIVITY_DISPLAY_TTL_MS,
} from "../../../infra/relay/src/agentActivity/agentActivityAggregate.ts";

export {
  alertForActivityRows,
  attentionTransitionRows,
  rowPhasesChanged,
  shouldAlertForActivity,
  terminalTransitionRows,
  type AgentActivityAlert,
} from "../../../infra/relay/src/agentActivity/agentActivityAlerts.ts";

export {
  isExpiredAgentActivityState,
  isTerminalPhase,
  MAX_SUMMARY_TEXT_LENGTH,
  notificationForActivity,
  truncateText,
} from "../../../infra/relay/src/agentActivity/agentActivityPayloads.ts";

export type { ApnsNotificationPayload } from "../../../infra/relay/src/agentActivity/apnsDeliveryJobs.ts";
