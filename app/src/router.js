import { createRouter, createWebHashHistory } from "vue-router";
import { ensureAccess, isSignedIn, onSessionChange } from "./lib/altengine.js";

const routes = [
  { path: "/", name: "dashboard", component: () => import("./views/Dashboard.vue"), meta: { title: "Dashboard" } },
  { path: "/boards", name: "boards", component: () => import("./views/Boards.vue"), meta: { title: "Boards" } },
  { path: "/office", name: "offices", component: () => import("./views/OfficeAll.vue"), meta: { title: "Office" } },
  { path: "/signin", name: "signin", component: () => import("./views/SignIn.vue"), meta: { title: "Sign in", public: true } },
  // Public, and it has to be: it configures the auth instance that signing in would use.
  { path: "/connect", name: "connect", component: () => import("./views/Connect.vue"), meta: { title: "Connect your altengine", public: true } },
  { path: "/pair", name: "pair", component: () => import("./views/Pair.vue"), meta: { title: "Pair a machine" } },
  { path: "/notifications", name: "notifications", component: () => import("./views/Notifications.vue"), meta: { title: "Notifications" } },
  { path: "/sign-in-settings", name: "signin-settings", component: () => import("./views/SignInSettings.vue"), meta: { title: "Who can sign in" } },
  { path: "/machines", name: "runners", component: () => import("./views/Runners.vue"), meta: { title: "Your machines" } },
  { path: "/b/:projectId", name: "board", component: () => import("./views/Board.vue"), props: true, meta: { title: "Board" } },
  { path: "/b/:projectId/office", name: "office", component: () => import("./views/Office.vue"), props: true, meta: { title: "Office" } },
  { path: "/b/:projectId/notes", name: "notes", component: () => import("./views/Notes.vue"), props: true, meta: { title: "Notes" } },
  { path: "/b/:projectId/settings", name: "settings", component: () => import("./views/Settings.vue"), props: true, meta: { title: "Board settings" } },
  { path: "/b/:projectId/d/:dutyId", name: "duty", component: () => import("./views/Duty.vue"), props: true, meta: { title: "Duty" } },
  { path: "/:pathMatch(.*)*", name: "notfound", component: () => import("./views/NotFound.vue"), meta: { title: "Not found", public: true } },
];

export const router = createRouter({
  // Hash history, so the console works on any static host, at any path, with no rewrite rules —
  // history URLs would need every path to fall back to index.html.
  history: createWebHashHistory(),
  routes,
});

router.beforeEach(async (to) => {
  // The office used to be a view of the Boards page; a link or bookmark to it lands on the Office
  // now, with whatever duty it had open. Here rather than on the route, which would miss it when
  // only the query changes on a Boards page already open.
  if (to.name === "boards" && to.query.view === "office") {
    const { view, ...query } = to.query;
    return { name: "offices", query };
  }
  if (!to.meta.public && !isSignedIn()) return { name: "signin", query: { next: to.fullPath } };
  if (to.name === "signin" && isSignedIn()) return { name: "dashboard" };
  // Before any page that reads the datastore: the token must carry the claim the rules check.
  // Memoised, so this is one request a page load however many navigations follow.
  if (!to.meta.public) {
    const access = await ensureAccess();
    // An address this deployment does not let in: the session is over; the sign-in page says why.
    if (access && access.refused) return { name: "signin" };
  }
  return true;
});

/**
 * A session that ends while the app is open sends you to sign in.
 *
 * The guard above only runs on navigation, and a session does not end on a navigation — it
 * ends when a refresh fails, mid-page, with the board already on screen. Without this the
 * app stayed exactly where it was, every call failing, and the way out was to notice the
 * sign-out button. `next` is kept so signing back in returns to the same board.
 */
onSessionChange((s) => {
  if (s.idToken) return;
  const current = router.currentRoute.value;
  if (current.meta.public) return;
  router.replace({ name: "signin", query: { next: current.fullPath } });
});

// A route change in a single-page app is a navigation to a screen reader only if the
// title changes and focus moves — App.vue moves focus; this is the other half.
router.afterEach((to) => {
  document.title = `${to.meta.title || "DutyBoard"} · DutyBoard`;
});
