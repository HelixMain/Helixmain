import { Routes, Route, Navigate, useParams } from 'react-router-dom'
import { Layout } from './components/Layout'
import { DirectoryPage } from './pages/DirectoryPage'
import { PublicCardPage } from './pages/PublicCardPage'
import { SubmitCardPage } from './pages/SubmitCardPage'
import { ReviewPage } from './pages/ReviewPage'
import { DashboardPage }     from './pages/DashboardPage'
import { OnboardPage }       from './pages/OnboardPage'
import { GreetingPage }      from './pages/GreetingPage'
import { ApprovalsPage }     from './pages/ApprovalsPage'
import { PlaygroundPage }    from './pages/PlaygroundPage'
import { LeadHunterPage }    from './pages/LeadHunterPage'
import { SalesPipelinePage } from './pages/SalesPipelinePage'
import { IntelPage }         from './pages/IntelPage'
import { CampaignPage }      from './pages/CampaignPage'
import { SchedulePage }      from './pages/SchedulePage'
import { VoiceStudioPage }   from './pages/VoiceStudioPage'
import { PortfolioPage }     from './pages/PortfolioPage'
import { BillingPage }       from './pages/BillingPage'
import { SecurityPage }      from './pages/SecurityPage'
import { SidIdentityPage }   from './pages/SidIdentityPage'
import { CommunicationsPage } from './pages/CommunicationsPage'
import { AvatarMediaPage }    from './pages/AvatarMediaPage'
import { DevConsolePage }     from './pages/DevConsolePage'
import { AgentNetworkPage }   from './pages/AgentNetworkPage'
import { MemoryPage }         from './pages/MemoryPage'
import { ToolsPage }          from './pages/ToolsPage'
import { SettingsPage }      from './pages/SettingsPage'
import { SettingsLayout }    from './pages/SettingsLayout'

import { CardLayout }    from './pages/card/CardLayout'
import { OverviewTab }   from './pages/card/OverviewTab'
import { CardTab }       from './pages/card/CardTab'
import { SiteTab }       from './pages/card/SiteTab'
import { HistoryTab }    from './pages/card/HistoryTab'
import { AiTab }         from './pages/card/AiTab'
import { PlaygroundTab } from './pages/card/PlaygroundTab'
import { SettingsTab }   from './pages/card/SettingsTab'
import { LeadsLayout }   from './pages/leads/LeadsLayout'

/** /company/:id → /card/:id, preserving the id. */
function LegacyCompany() {
  const { id } = useParams<{ id: string }>()
  return <Navigate to={id ? `/card/${id}` : '/owner'} replace />
}

/** Redirect inside a card: /card/:id/<old> → /card/:id/<to>.
 *  Absolute (built from the route param) on purpose — a relative <Navigate to="playground">
 *  resolved against the ROOT here and landed on the global legacy /playground route → "/". */
function CardRedirect({ to }: { to: string }) {
  const { id } = useParams<{ id: string }>()
  return <Navigate to={id ? `/card/${id}/${to}` : '/owner'} replace />
}

export default function App() {
  return (
    <Routes>
      {/* Public, no-login, read-only directory surface. */}
      <Route index element={<DirectoryPage />} />
      <Route path="directory" element={<DirectoryPage />} />
      <Route path="directory/" element={<DirectoryPage />} />
      <Route path="cards/:id" element={<PublicCardPage />} />
      <Route path="submit" element={<SubmitCardPage />} />
      {/* Internal review UI; server-side auth only, no login ritual here. */}
      <Route path="review" element={<ReviewPage />} />

      <Route element={<Layout />}>
        {/* Internal owner dashboard (the original dashboard now lives at /owner). */}
        <Route path="owner"            element={<DashboardPage />} />
        <Route path="onboard"          element={<OnboardPage />} />

        {/* Settings — the account section: AI & keys, Portfolio, Billing, Approvals. */}
        <Route path="settings" element={<SettingsLayout />}>
          <Route index            element={<SettingsPage />} />
          <Route path="portfolio" element={<PortfolioPage />} />
          <Route path="billing"   element={<BillingPage />} />
          <Route path="approvals" element={<ApprovalsPage />} />
          <Route path="security"  element={<SecurityPage />} />
          <Route path="identity"  element={<SidIdentityPage />} />
          <Route path="communications" element={<CommunicationsPage />} />
          <Route path="media"     element={<AvatarMediaPage />} />
          <Route path="console"   element={<DevConsolePage />} />
          <Route path="network"   element={<AgentNetworkPage />} />
          <Route path="memory" element={<MemoryPage />} />
          <Route path="tools" element={<ToolsPage />} />
        </Route>

        {/* Leads — the ACCOUNT OWNER's client acquisition. Deliberately NOT a
            card tab: a card is a business you already serve; leads are the
            businesses you have not signed yet. */}
        <Route path="leads" element={<LeadsLayout />}>
          <Route index                 element={<LeadHunterPage />} />
          <Route path="pipeline"       element={<SalesPipelinePage />} />
          <Route path="schedule"       element={<SchedulePage />} />
        </Route>

        {/* The card is the hub. Everything business-scoped lives here. */}
        <Route path="card/:id" element={<CardLayout />}>
          <Route index                 element={<OverviewTab />} />
          <Route path="card"           element={<CardTab />} />
          {/* Playground = the old Voice + Studio + Playground tabs, merged. */}
          <Route path="playground"     element={<PlaygroundTab />}>
            <Route index               element={<GreetingPage />} />
            <Route path="audio"        element={<VoiceStudioPage />} />
            <Route path="lab"          element={<PlaygroundPage />} />
          </Route>
          <Route path="site"           element={<SiteTab />} />
          <Route path="campaigns"      element={<CampaignPage />} />
          <Route path="intel"          element={<IntelPage />} />
          <Route path="settings"       element={<SettingsTab />}>
            <Route index               element={<AiTab />} />
            <Route path="approvals"    element={<ApprovalsPage scoped />} />
            <Route path="history"      element={<HistoryTab />} />
          </Route>

          {/* The old flat tabs → their new section, so bookmarks keep working. */}
          <Route path="voice"          element={<CardRedirect to="playground" />} />
          <Route path="studio"         element={<CardRedirect to="playground" />} />
          <Route path="studio/audio"   element={<CardRedirect to="playground/audio" />} />
          <Route path="approvals"      element={<CardRedirect to="settings/approvals" />} />
          <Route path="history"        element={<CardRedirect to="settings/history" />} />
          <Route path="leads"          element={<Navigate to="/leads" replace />} />
          <Route path="pipeline"       element={<Navigate to="/leads/pipeline" replace />} />
          <Route path="schedule"       element={<Navigate to="/leads/schedule" replace />} />
        </Route>

        {/* Legacy routes from the tool-centric IA */}
        <Route path="company/:id" element={<LegacyCompany />} />
        <Route path="portfolio"   element={<Navigate to="/settings/portfolio" replace />} />
        <Route path="billing"     element={<Navigate to="/settings/billing" replace />} />
        <Route path="approvals"   element={<Navigate to="/settings/approvals" replace />} />
        <Route path="pipeline"    element={<Navigate to="/leads/pipeline" replace />} />
        <Route path="schedule"    element={<Navigate to="/leads/schedule" replace />} />
        <Route path="campaigns"   element={<Navigate to="/owner" replace />} />
        <Route path="intel"       element={<Navigate to="/owner" replace />} />
        <Route path="playground"  element={<Navigate to="/owner" replace />} />
        <Route path="greeting"    element={<Navigate to="/owner" replace />} />
        <Route path="voice-studio" element={<Navigate to="/owner" replace />} />
        <Route path="leads"       element={<Navigate to="/leads" replace />} />
        <Route path="*"           element={<Navigate to="/owner" replace />} />
      </Route>
    </Routes>
  )
}
