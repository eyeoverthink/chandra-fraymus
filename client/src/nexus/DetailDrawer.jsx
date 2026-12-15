import React from 'react';
import ErrorBoundary from '../ErrorBoundary.jsx';
import DashboardPanel from '../panels/DashboardPanel.jsx';
import IntelligencePanel from '../panels/IntelligencePanel.jsx';
import FleetPanel from '../panels/FleetPanel.jsx';
import CommercePanel from '../panels/CommercePanel.jsx';
import AutomationsPanel from '../panels/AutomationsPanel.jsx';
import McpPanel from '../panels/McpPanel.jsx';
import BrowserPanel from '../panels/BrowserPanel.jsx';
import VertisoPanel from '../panels/VertisoPanel.jsx';
import OutlierPanel from '../panels/OutlierPanel.jsx';
import DeployPanel from '../panels/DeployPanel.jsx';
import SiteCms from '../panels/SiteCms.jsx';
import AppBuilds from '../panels/AppBuilds.jsx';
import BusPanel from '../panels/BusPanel.jsx';
import HealthPanel from '../panels/HealthPanel.jsx';
import MediaPanel from '../panels/MediaPanel.jsx';
import ForgePanel from '../panels/ForgePanel.jsx';
import SettingsPanel from '../panels/SettingsPanel.jsx';
import AgentChatPanel from '../panels/AgentChatPanel.jsx';
import ActivityTimeline from '../panels/ActivityTimeline.jsx';
import SystemMetrics from '../panels/SystemMetrics.jsx';
import AgentProfiles from '../panels/AgentProfiles.jsx';
import MemoryBrowser from '../panels/MemoryBrowser.jsx';
import RunHistory from '../panels/RunHistory.jsx';
import EvolutionLog from '../panels/EvolutionLog.jsx';
import SystemPulse from '../panels/SystemPulse.jsx';
import LeaderboardPanel from '../panels/LeaderboardPanel.jsx';
import CollabPanel from '../panels/CollabPanel.jsx';
import CreationStudio from '../panels/CreationStudio.jsx';
import EmailPanel from '../panels/EmailPanel.jsx';
import CastPanel from '../panels/CastPanel.jsx';
import SocialPanel from '../panels/SocialPanel.jsx';
import DistributionPanel from '../panels/DistributionPanel.jsx';
import AnalyticsPanel from '../panels/AnalyticsPanel.jsx';
import NerveCenterPanel from '../panels/NerveCenterPanel.jsx';
import LearningLoopPanel from '../panels/LearningLoopPanel.jsx';
import CalendarPanel from '../panels/CalendarPanel.jsx';
import AbTestingPanel from '../panels/AbTestingPanel.jsx';
import TrendRadarPanel from '../panels/TrendRadarPanel.jsx';
import AudiencePanel from '../panels/AudiencePanel.jsx';
import RepurposePanel from '../panels/RepurposePanel.jsx';
import ChainPanel from '../panels/ChainPanel.jsx';
import ObservatoryPanel from '../panels/ObservatoryPanel.jsx';
import DebatePanel from '../panels/DebatePanel.jsx';
import GoalsPanel from '../panels/GoalsPanel.jsx';
import FeedbackPanel from '../panels/FeedbackPanel.jsx';
import BandsPanel from '../panels/BandsPanel.jsx';
import SelfModificationPanel from '../panels/SelfModificationPanel.jsx';
import ModelRouterPanel from '../panels/ModelRouterPanel.jsx';
import PerspectivePanel from '../panels/PerspectivePanel.jsx';
import SwarmPanel from '../panels/SwarmPanel.jsx';
import StrategyPanel from '../panels/StrategyPanel.jsx';
import TrustPanel from '../panels/TrustPanel.jsx';
import SecurityFindingsPanel from '../panels/SecurityFindingsPanel.jsx';
import SubconsciousPanel from '../panels/SubconsciousPanel.jsx';
import OuroborosCyclePanel from '../panels/OuroborosCyclePanel.jsx';
import OuroborosLineagePanel from '../panels/OuroborosLineagePanel.jsx';
import IntegrityPanel from '../panels/IntegrityPanel.jsx';
import CrossTabPanel from '../panels/CrossTabPanel.jsx';
import ContentNexusPanel from '../panels/ContentNexusPanel.jsx';
import ObservabilityPanel from '../panels/ObservabilityPanel.jsx';
import ResiliencePanel from '../panels/ResiliencePanel.jsx';
import PerformancePanel from '../panels/PerformancePanel.jsx';
import CachingPanel from '../panels/CachingPanel.jsx';
import DbOptimizePanel from '../panels/DbOptimizePanel.jsx';
import SupervisorPanel from '../panels/SupervisorPanel.jsx';
import GatewayPanel from '../panels/GatewayPanel.jsx';
import ConfigPanel from '../panels/ConfigPanel.jsx';

const PANELS = {
  dashboard: { component: DashboardPanel, label: 'System Dashboard', needsHealth: true },
  intelligence: { component: IntelligencePanel, label: 'Intelligence' },
  fleet: { component: FleetPanel, label: 'Agent Fleet' },
  bus: { component: BusPanel, label: 'Agent Live Bus' },
  commerce: { component: CommercePanel, label: 'Commerce Pipelines' },
  deploy: { component: DeployPanel, label: 'Deploy-as-API' },
  'site-cms': { component: SiteCms, label: 'Site CMS' },
  'app-builds': { component: AppBuilds, label: 'App Builds' },
  automations: { component: AutomationsPanel, label: 'Automations' },
  mcp: { component: McpPanel, label: 'MCP Gateway' },
  browser: { component: BrowserPanel, label: 'Browser' },
  vertiso: { component: VertisoPanel, label: 'Vertiso / RSI' },
  outlier: { component: OutlierPanel, label: 'Outlier Board' },
  health: { component: HealthPanel, label: 'System Health Monitor' },
  media: { component: MediaPanel, label: 'Media Hub' },
  forge: { component: ForgePanel, label: 'Forge + Synthesis' },
  settings: { component: SettingsPanel, label: 'System Settings' },
  chat: { component: AgentChatPanel, label: 'Agent Chat' },
  timeline: { component: ActivityTimeline, label: 'Activity Timeline' },
  metrics: { component: SystemMetrics, label: 'System Metrics' },
  profiles: { component: AgentProfiles, label: 'Agent Profiles' },
  memory: { component: MemoryBrowser, label: 'Memory Browser' },
  'run-history': { component: RunHistory, label: 'Run History' },
  evolution: { component: EvolutionLog, label: 'Evolution Log' },
  pulse: { component: SystemPulse, label: 'System Pulse' },
  leaderboard: { component: LeaderboardPanel, label: 'Agent Leaderboard' },
  collab: { component: CollabPanel, label: 'Agent Collaboration' },
  creation: { component: CreationStudio, label: 'Creation Studio' },
  email: { component: EmailPanel, label: 'Email' },
  cast: { component: CastPanel, label: 'The Cast' },
  social: { component: SocialPanel, label: 'Social' },
  distribution: { component: DistributionPanel, label: 'Distribution — Outbox' },
  analytics: { component: AnalyticsPanel, label: 'Analytics Feedback' },
  'nerve-center': { component: NerveCenterPanel, label: 'Intelligence Nerve Center' },
  'learning-loop': { component: LearningLoopPanel, label: 'Learning Loop' },
  calendar: { component: CalendarPanel, label: 'Content Calendar' },
  'ab-testing': { component: AbTestingPanel, label: 'A/B Testing Engine' },
  'trend-radar': { component: TrendRadarPanel, label: 'Trend Radar' },
  audience: { component: AudiencePanel, label: 'Audience Intelligence' },
  repurpose: { component: RepurposePanel, label: 'Content Repurposing' },
  chain: { component: ChainPanel, label: 'Logic Chain' },
  observatory: { component: ObservatoryPanel, label: 'Intelligence Observatory' },
  debate: { component: DebatePanel, label: 'Debate Protocol' },
  goals: { component: GoalsPanel, label: 'Autonomous Goals' },
  feedback: { component: FeedbackPanel, label: 'Outcome Feedback' },
  bands: { component: BandsPanel, label: 'Bands' },
  selfmod: { component: SelfModificationPanel, label: 'Self-Modification Kernel' },
  'model-router': { component: ModelRouterPanel, label: 'Model Pool' },
  perspective: { component: PerspectivePanel, label: 'Perspective Engine' },
  swarm: { component: SwarmPanel, label: 'Swarm Protocol' },
  strategy: { component: StrategyPanel, label: 'Strategy Engine' },
  trust: { component: TrustPanel, label: 'Trust Engine' },
  'security-findings': { component: SecurityFindingsPanel, label: 'Security Findings' },
  subconscious: { component: SubconsciousPanel, label: 'Subconscious Engine' },
  'ouroboros-cycle': { component: OuroborosCyclePanel, label: 'Ouroboros RSI' },
  'ouroboros-lineage': { component: OuroborosLineagePanel, label: 'Ouroboros Lineage' },
  integrity: { component: IntegrityPanel, label: 'System Integrity' },
  'cross-tab': { component: CrossTabPanel, label: 'Cross-Tab Intelligence' },
  'content-nexus': { component: ContentNexusPanel, label: 'Content Nexus' },
  observability: { component: ObservabilityPanel, label: 'Observability' },
  resilience: { component: ResiliencePanel, label: 'Resilience & Recovery' },
  performance: { component: PerformancePanel, label: 'Performance & Profiling' },
  caching: { component: CachingPanel, label: 'Caching & Optimization' },
  'db-optimize': { component: DbOptimizePanel, label: 'Database Optimization' },
  supervisor: { component: SupervisorPanel, label: 'Process Supervisor' },
  gateway: { component: GatewayPanel, label: 'API Gateway' },
  config: { component: ConfigPanel, label: 'Configuration Management' },
};

export default function DetailDrawer({ panel, title, onClose, wsEvent, health, onOpenPanel }) {
  if (!panel || !PANELS[panel]) return null;
  const cfg = PANELS[panel];
  const Component = cfg.component;
  // every panel may open another ("see Model Pool", "open Social") — panels that do not use it ignore it
  const props = { wsEvent, onOpenPanel };
  if (cfg.needsHealth) props.health = health;

  return (
    <div className="detail-drawer" style={{
      position: 'fixed', top: 0, right: 0, bottom: 0,
      width: '55%', minWidth: 480, maxWidth: 900,
      background: '#0a0a0f', borderLeft: '1px solid #222',
      zIndex: 100, display: 'flex', flexDirection: 'column',
      boxShadow: '-8px 0 32px rgba(0,0,0,0.5)',
      animation: 'drawerSlide 0.2s ease-out',
    }}>
      <style>{`@keyframes drawerSlide { from { transform: translateX(100%); } to { transform: translateX(0); } }`}</style>

      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        padding: '14px 20px', borderBottom: '1px solid #222', flexShrink: 0,
      }}>
        <h3 style={{ fontSize: 15, fontWeight: 600, color: '#e0e0e8', margin: 0 }}>
          {title || cfg.label}
        </h3>
        <button onClick={onClose} style={{
          background: '#1a1a2e', border: '1px solid #333', borderRadius: 6,
          padding: '4px 12px', color: '#888', cursor: 'pointer', fontSize: 13,
        }}>✕ Close</button>
      </div>

      <div style={{ flex: 1, overflow: 'auto' }}>
        <ErrorBoundary label={cfg.label}>
          <Component {...props} />
        </ErrorBoundary>
      </div>
    </div>
  );
}
