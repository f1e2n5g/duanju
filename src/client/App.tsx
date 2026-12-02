import { InviteFriendsPage, MyAiContinuationsPage } from "./pages/ai-invite";
import { useSession } from "./session";
import { api } from "./api";
import { lazy, Suspense, useEffect, useState } from "react";
import { Route, Routes } from "react-router";
import { OAuthCompletePage, PersonPage } from "./pages/social";
import { LegalPage } from "./pages/legal";
import { PublicLayout } from "./layout/PublicLayout";
import { HomePage, NotFoundPage } from "./pages/public";
import { LoginPage, InvitePage, OwnerSetupPage, MfaPage, RegisterPage, ForgotPasswordPage } from "./pages/auth";
import { MePage, AccountSettingsPage, PointsPage, FollowingPage, NotificationsPage } from "./pages/me";
import { SeriesPage, WatchPage, SeriesListPage } from "./pages/watch";
import { DiscoverPage, PostPage, SubmitPage, MySubmissionsPage, SubmissionEditPage } from "./pages/fan";
import { CommunityPage, PostDetailPage } from "./pages/community";
import { RewardsPage } from "./pages/rewards";
import { WeeklyPage } from "./pages/weekly";
import { PollCenterPage, PollDetailPage } from "./pages/polls";
import { SupportPage } from "./pages/support";

const AdminRoutes = lazy(() => import("./AdminRoutes"));
const CardsShopPage = lazy(() => import("./pages/cards").then((m) => ({ default: m.CardsShopPage })));
const CardsAlbumPage = lazy(() => import("./pages/cards").then((m) => ({ default: m.CardsAlbumPage })));
const CardsStarsPage = lazy(() => import("./pages/cards-stars").then((m) => ({ default: m.CardsStarsPage })));
const CardsLogPage = lazy(() => import("./pages/cards").then((m) => ({ default: m.CardsLogPage })));
const CardsTradePage = lazy(() => import("./pages/cards-trade").then((m) => ({ default: m.CardsTradePage })));
const QuizPage = lazy(() => import("./pages/quiz").then((m) => ({ default: m.QuizPage })));
const QuizAnswersPage = lazy(() => import("./pages/quiz").then((m) => ({ default: m.QuizAnswersPage })));
const QuizHistoryPage = lazy(() => import("./pages/quiz").then((m) => ({ default: m.QuizHistoryPage })));
const NovelsHomePage = lazy(() => import("./pages/novels").then((m) => ({ default: m.NovelsHomePage })));
const NovelDetailPage = lazy(() => import("./pages/novels").then((m) => ({ default: m.NovelDetailPage })));
const NovelReaderPage = lazy(() => import("./pages/novel-reader").then((m) => ({ default: m.NovelReaderPage })));
const MyNovelsPage = lazy(() => import("./pages/novel-studio").then((m) => ({ default: m.MyNovelsPage })));
const NovelEditorPage = lazy(() => import("./pages/novel-studio").then((m) => ({ default: m.NovelEditorPage })));
const PodcastsPage = lazy(() => import("./pages/podcasts").then((m) => ({ default: m.PodcastsPage })));
const PodcastDetailPage = lazy(() => import("./pages/podcasts").then((m) => ({ default: m.PodcastDetailPage })));
const PodcastNewPage = lazy(() => import("./pages/podcasts").then((m) => ({ default: m.PodcastNewPage })));
const MessagesPage = lazy(() => import("./chat/ChatPages").then((m) => ({ default: m.MessagesPage })));
const ChatPage = lazy(() => import("./chat/ChatPages").then((m) => ({ default: m.ChatPage })));
const JoinGroupPage = lazy(() => import("./chat/ChatPages").then((m) => ({ default: m.JoinGroupPage })));

export function App() {
  return (
    <Routes>
      <Route element={<PublicLayout />}>
        <Route index element={<HomePage />} />
        <Route path="discover" element={<DiscoverPage />} />
        <Route path="posts/:id" element={<PostPage />} />
        <Route path="submit" element={<SubmitPage />} />
        <Route path="me/submissions" element={<MySubmissionsPage />} />
        <Route path="me/submissions/:id" element={<SubmissionEditPage />} />
        <Route path="following" element={<FollowingPage />} />
        <Route path="novels" element={<Suspense fallback={<p className="muted">正在加载…</p>}><NovelsHomePage /></Suspense>} />
        <Route path="novels/:id" element={<Suspense fallback={<p className="muted">正在加载…</p>}><NovelDetailPage /></Suspense>} />
        <Route path="novels/:id/read/:chapterNo" element={<Suspense fallback={<p className="muted">正在加载…</p>}><NovelReaderPage /></Suspense>} />
        <Route path="me/novels" element={<Suspense fallback={<p className="muted">正在加载…</p>}><MyNovelsPage /></Suspense>} />
        <Route path="me/novels/:id" element={<Suspense fallback={<p className="muted">正在加载…</p>}><NovelEditorPage /></Suspense>} />

        <Route path="podcasts" element={<Suspense fallback={<p className="muted">正在加载…</p>}><PodcastsPage /></Suspense>} />
        <Route path="podcasts/new" element={<Suspense fallback={<p className="muted">正在加载…</p>}><PodcastNewPage /></Suspense>} />
        <Route path="podcasts/:id" element={<Suspense fallback={<p className="muted">正在加载…</p>}><PodcastDetailPage /></Suspense>} />
        <Route path="community" element={<CommunityPage />} />
        <Route path="community/p/:id" element={<PostDetailPage />} />
        <Route path="series" element={<SeriesListPage />} />
        <Route path="series/:slug" element={<SeriesPage />} />
        <Route path="watch/:episodeId" element={<WatchPage />} />
        <Route path="u/:id" element={<PersonPage />} />
        <Route path="oauth/complete" element={<OAuthCompletePage />} />
        <Route path="legal/:document" element={<LegalPage />} />
        <Route path="me" element={<MePage />} />
        <Route path="settings/account" element={<AccountSettingsPage />} />
        <Route path="me/points" element={<PointsPage />} />
        <Route path="me/ai" element={<MyAiContinuationsPage />} />
        <Route path="me/invite" element={<InviteFriendsPage />} />
        <Route path="rewards" element={<RewardsPage />} />
        <Route path="polls" element={<PollCenterPage />} />
        <Route path="polls/:id" element={<PollDetailPage />} />
        <Route path="support" element={<SupportPage />} />
        <Route path="weekly" element={<WeeklyPage />} />
        <Route path="weekly/:id" element={<WeeklyPage />} />
        <Route path="cards" element={<Suspense fallback={<p className="muted">正在加载…</p>}><CardsShopPage /></Suspense>} />
        <Route path="cards/album" element={<Suspense fallback={<p className="muted">正在加载…</p>}><CardsAlbumPage /></Suspense>} />
        <Route path="cards/stars" element={<Suspense fallback={<p className="muted">正在加载…</p>}><CardsStarsPage /></Suspense>} />
        <Route path="cards/log" element={<Suspense fallback={<p className="muted">正在加载…</p>}><CardsLogPage /></Suspense>} />
        <Route path="cards/trade" element={<Suspense fallback={<p className="muted">正在加载…</p>}><CardsTradePage /></Suspense>} />
        <Route path="quiz" element={<Suspense fallback={<p className="muted">正在加载…</p>}><QuizPage /></Suspense>} />
        <Route path="quiz/answers" element={<Suspense fallback={<p className="muted">正在加载…</p>}><QuizAnswersPage /></Suspense>} />
        <Route path="quiz/history" element={<Suspense fallback={<p className="muted">正在加载…</p>}><QuizHistoryPage /></Suspense>} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="messages" element={<Suspense fallback={<p className="muted">正在加载…</p>}><MessagesPage /></Suspense>} />
        <Route path="messages/join" element={<Suspense fallback={<p className="muted">正在加载…</p>}><JoinGroupPage /></Suspense>} />
        <Route path="messages/join/:no" element={<Suspense fallback={<p className="muted">正在加载…</p>}><JoinGroupPage /></Suspense>} />
        <Route path="messages/:id" element={<Suspense fallback={<p className="muted">正在加载…</p>}><ChatPage /></Suspense>} />
        <Route path="register" element={<RegisterPage />} />
        <Route path="forgot-password" element={<ForgotPasswordPage />} />
        <Route path="login" element={<LoginPage />} />
        <Route path="invite" element={<InvitePage />} />
        <Route path="setup/owner" element={<OwnerSetupPage />} />
        <Route path="mfa" element={<MfaPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
      <Route path="admin/*" element={<Suspense fallback={<p>正在加载后台…</p>}><AdminRoutes /></Suspense>} />
    </Routes>
  );
}

