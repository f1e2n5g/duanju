import { AdminAiContinue } from "./pages/admin/AiContinue";
import { AdminBadges } from "./pages/admin/Badges";
import { AdminNovels } from "./pages/admin/Novels";
import { Route, Routes } from "react-router";
import { AdminDouyinReviews } from "./pages/social";
import { AdminLayout } from "./layout/AdminLayout";
import { AdminDashboard } from "./pages/admin/Dashboard";
import { AdminStaff } from "./pages/admin/Staff";
import { AdminAudit } from "./pages/admin/Audit";
import { AdminSeries } from "./pages/admin/Series";
import { AdminSeriesDetail } from "./pages/admin/SeriesDetail";
import { AdminContentDetail } from "./pages/admin/ContentDetail";
import { AdminReviews } from "./pages/admin/Reviews";
import { AdminMedia } from "./pages/admin/Media";
import { AdminSettings } from "./pages/admin/Settings";
import { AdminCommunity } from "./pages/admin/Community";
import { AdminSubmissions, AdminFanKpi } from "./pages/admin/FanWorks";
import { AdminMembers } from "./pages/admin/Members";
import { AdminInvites } from "./pages/admin/Invites";
import { AdminOfficialStats } from "./pages/admin/OfficialStats";
import { AdminGuangzhou } from "./pages/admin/Guangzhou";
import { AdminIpBlocks } from "./pages/admin/IpBlocks";
import { AdminLoginEvents } from "./pages/admin/LoginEvents";
import { AdminRewards } from "./pages/admin/Rewards";
import { AdminCards } from "./pages/admin/Cards";
import { AdminDanmaku } from "./pages/admin/Danmaku";
import { AdminWeekly } from "./pages/admin/Weekly";
import { AdminPodcasts } from "./pages/admin/Podcasts";
import { AdminReleases } from "./pages/admin/ReleaseTools";
import { AdminAccount } from "./pages/admin/Account";
import { AdminSupport } from "./pages/admin/Support";
import { AdminPolls } from "./pages/admin/Polls";
import { AdminChat } from "./pages/admin/Chat";

export default function AdminRoutes() {
  return (
    <Routes>
      <Route element={<AdminLayout />}>
        <Route index element={<AdminDashboard />} />
        <Route path="staff" element={<AdminStaff />} />
        <Route path="series" element={<AdminSeries />} />
        <Route path="series/:id" element={<AdminSeriesDetail />} />
        <Route path="contents/:id" element={<AdminContentDetail />} />
        <Route path="reviews" element={<AdminReviews />} />
        <Route path="media" element={<AdminMedia />} />
        <Route path="settings" element={<AdminSettings />} />
        <Route path="community" element={<AdminCommunity />} />
        <Route path="submissions" element={<AdminSubmissions />} />
        <Route path="badges" element={<AdminBadges />} />
        <Route path="members" element={<AdminMembers />} />
        <Route path="douyin" element={<AdminDouyinReviews />} />
        <Route path="fanworks" element={<AdminFanKpi />} />
        <Route path="weekly" element={<AdminWeekly />} />
        <Route path="podcasts" element={<AdminPodcasts />} />
        <Route path="releases" element={<AdminReleases />} />
        <Route path="invites" element={<AdminInvites />} />
        <Route path="official-stats" element={<AdminOfficialStats />} />
        <Route path="guangzhou" element={<AdminGuangzhou />} />
        <Route path="ip-blocks" element={<AdminIpBlocks />} />
        <Route path="login-events" element={<AdminLoginEvents />} />
        <Route path="rewards" element={<AdminRewards />} />
        <Route path="cards" element={<AdminCards />} />
        <Route path="danmaku" element={<AdminDanmaku />} />
        <Route path="novels" element={<AdminNovels />} />
        <Route path="ai-continue" element={<AdminAiContinue />} />
        <Route path="audit" element={<AdminAudit />} />
        <Route path="account" element={<AdminAccount />} />
        <Route path="support" element={<AdminSupport />} />
        <Route path="polls" element={<AdminPolls />} />
        <Route path="chat" element={<AdminChat />} />
      </Route>
    </Routes>
  );
}
