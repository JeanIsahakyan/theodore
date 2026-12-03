//! A space's "turn finished" notification and what a click on it does
//! (docs/spaces.md, Notifications).
//!
//! ```text
//! UI ── notify_space(space, title, body) ──▶ SpaceNotices::replace
//!   │    the space's previous notification ──▶ Notifier::withdraw
//!   ▼    (one per space in Notification Center, the newest)
//!   Notifier::show
//!   macOS app bundle ── mac-notification-sys, a thread waits per notification
//!   │    click ──▶ focus_main ──▶ emit `open-space` <id> ──▶ UI opens the space
//!   │    returns true: the UI keeps no fallback
//!   elsewhere (dev run, bare binary, other OS) ── notification plugin
//!        returns false: the UI opens the space on the next window focus
//!
//! UI ── notify_report(url, title, body) ──▶ Notifier::show   ("My reports")
//!        click ──▶ the issue opens in the browser
//! ```

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, Emitter, Runtime};

/// Event carrying the id of the space whose notification was clicked.
pub const EVENT_OPEN_SPACE: &str = "open-space";

/// What the notification says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub body: Option<String>,
}

/// Runs once, when the user clicks the notification.
pub type OnClick = Box<dyn FnOnce() + Send + 'static>;

/// Shows notifications.
pub trait Notifier: Send + Sync {
    /// Shows `notice`. `true` when a click on it will run `on_click`;
    /// `false` when this notifier can't tell (the click is lost).
    fn show(&self, notice: Notice, on_click: OnClick) -> bool;

    /// Takes `notice` back out of Notification Center, when this notifier
    /// can (a newer one about the same space replaces it). Default: no-op.
    fn withdraw(&self, _notice: &Notice) {}
}

/// The last notification shown per space: a newer one about the same
/// space replaces it instead of piling up next to it.
#[derive(Default)]
pub struct SpaceNotices(Mutex<HashMap<String, Notice>>);

impl SpaceNotices {
    /// Records `notice` as `space`'s current one; the one it replaces.
    pub fn replace(&self, space: &str, notice: &Notice) -> Option<Notice> {
        let mut last = self.0.lock().unwrap_or_else(|e| e.into_inner());
        last.insert(space.to_owned(), notice.clone())
    }
}

/// What a click does to the app window.
pub trait SpaceWindow: Send + 'static {
    /// Brings the main window forward.
    fn focus(&self);
    /// Tells the UI to open `space`.
    fn open_space(&self, space: &str);
}

/// Shows `notice` for `space`, withdrawing the space's previous one; a
/// click focuses the window, then opens the space. Returns whether the
/// click will be reported.
pub fn notify_space(
    notifier: &dyn Notifier,
    last: &SpaceNotices,
    window: impl SpaceWindow,
    space: String,
    notice: Notice,
) -> bool {
    if let Some(previous) = last.replace(&space, &notice) {
        notifier.withdraw(&previous);
    }
    notifier.show(
        notice,
        Box::new(move || {
            window.focus();
            window.open_space(&space);
        }),
    )
}

/// What a click on the update notification does.
pub trait UpdateWindow: Send + 'static {
    /// Brings the main window forward.
    fn focus(&self);
    /// Restarts into the installed update; running turns pause and
    /// resume after it (`restart`).
    fn restart_to_update(&self);
}

/// "Theodore 0.1.3 is ready": shown once an update is installed on disk
/// while the window is in the background (the in-app pill covers the
/// foreground). A click brings the window up and restarts into it.
pub fn notify_update(notifier: &dyn Notifier, window: impl UpdateWindow, version: &str) -> bool {
    notifier.show(
        Notice {
            title: format!("Theodore {version} is ready"),
            body: Some("Click to restart into it.".into()),
        },
        Box::new(move || {
            window.focus();
            window.restart_to_update();
        }),
    )
}

/// What a click on a report's notification does ("My reports").
pub trait ReportWindow: Send + 'static {
    /// Opens the report's issue in the browser.
    fn open_issue(&self, url: &str);
}

/// "Your report #42 is fixed in #57", shown while the window is in the
/// background (the toast covers the foreground). A click opens the issue.
pub fn notify_report(
    notifier: &dyn Notifier,
    window: impl ReportWindow,
    url: String,
    notice: Notice,
) -> bool {
    notifier.show(notice, Box::new(move || window.open_issue(&url)))
}

impl<R: Runtime> ReportWindow for MainWindow<R> {
    fn open_issue(&self, url: &str) {
        use tauri_plugin_opener::OpenerExt;
        // Only a GitHub page: the URL came from the core, but a click is
        // no place to open anything else.
        if !url.starts_with("https://") {
            return;
        }
        if let Err(err) = self.0.opener().open_url(url, None::<&str>) {
            tracing::warn!(?err, "failed to open a report's issue");
        }
    }
}

/// The real window: the existing focus helper and a Tauri event.
pub struct MainWindow<R: Runtime>(pub AppHandle<R>);

impl<R: Runtime> SpaceWindow for MainWindow<R> {
    fn focus(&self) {
        if let Err(err) = crate::commands::focus_main(&self.0) {
            tracing::warn!(
                ?err,
                "failed to focus the window after a notification click"
            );
        }
    }

    fn open_space(&self, space: &str) {
        if let Err(err) = self.0.emit(EVENT_OPEN_SPACE, space) {
            tracing::warn!(?err, "failed to emit open-space");
        }
    }
}

/// The notification plugin: shows the notification, never reports a click.
pub struct PluginNotifier<R: Runtime>(pub AppHandle<R>);

impl<R: Runtime> Notifier for PluginNotifier<R> {
    fn show(&self, notice: Notice, _on_click: OnClick) -> bool {
        use tauri_plugin_notification::NotificationExt;
        let mut builder = self.0.notification().builder().title(notice.title);
        if let Some(body) = notice.body {
            builder = builder.body(body);
        }
        if let Err(err) = builder.show() {
            tracing::warn!(?err, "failed to show a notification");
        }
        false
    }
}

/// The notifier for this process: clicks reported on macOS from an app
/// bundle, the plugin everywhere else.
pub fn for_app<R: Runtime>(app: &AppHandle<R>) -> Arc<dyn Notifier> {
    #[cfg(target_os = "macos")]
    if let Some(mac) = mac::MacNotifier::new(&app.config().identifier) {
        return Arc::new(mac);
    }
    Arc::new(PluginNotifier(app.clone()))
}

/// At most `max` holders at once; a slot frees itself when dropped.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod slots {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Clone)]
    pub struct Slots {
        used: Arc<AtomicUsize>,
        max: usize,
    }

    pub struct Slot(Arc<AtomicUsize>);

    impl Slots {
        pub fn new(max: usize) -> Self {
            Self {
                used: Arc::default(),
                max,
            }
        }

        /// A free slot, or `None` when all `max` are taken.
        pub fn take(&self) -> Option<Slot> {
            if self.used.fetch_add(1, Ordering::AcqRel) >= self.max {
                self.used.fetch_sub(1, Ordering::AcqRel);
                return None;
            }
            Some(Slot(self.used.clone()))
        }

        #[cfg(test)]
        pub fn used(&self) -> usize {
            self.used.load(Ordering::Acquire)
        }
    }

    impl Drop for Slot {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::AcqRel);
        }
    }
}

/// `NSUserNotificationCenter` through `mac-notification-sys` (the crate the
/// notification plugin itself uses on macOS), asked to wait for the click.
/// The plugin's own click reporting never waits for a notification without
/// buttons, so it's bypassed here.
///
/// Sending blocks until the user clicks the notification, closes it, or it
/// leaves Notification Center (the crate polls for that every 0.5 s), so
/// each one waits on a thread of its own. A notification left in
/// Notification Center keeps its thread until the app quits; at most
/// [`MAX_WAITING`] wait at once, later ones are shown without waiting and
/// fall back to the UI's next-focus approximation.
///
/// Clicks only reach this process when the notification is posted under
/// the app's own bundle identifier, i.e. from inside `Theodore.app`. A dev
/// run or a bare binary posts as Terminal (the plugin's choice), and the
/// click goes to Terminal, so those keep the plugin.
#[cfg(target_os = "macos")]
mod mac {
    use mac_notification_sys::{Notification, NotificationResponse};

    use objc2::runtime::AnyObject;

    use super::slots::Slots;
    use super::{Notice, Notifier, OnClick};

    /// Notifications waiting for a click at once.
    pub const MAX_WAITING: usize = 16;

    pub struct MacNotifier {
        waiting: Slots,
    }

    impl MacNotifier {
        /// `None` outside an app bundle, or when macOS doesn't know the
        /// app's bundle identifier (the click couldn't come back).
        pub fn new(identifier: &str) -> Option<Self> {
            let exe = std::env::current_exe().ok()?;
            if !crate::deep_link::in_app_bundle(&exe) {
                return None;
            }
            // Must run before the first send: otherwise the crate looks an
            // identifier up through AppleScript and posts as Finder.
            if let Err(err) = mac_notification_sys::set_application(identifier) {
                tracing::warn!(%err, "notifications can't report clicks");
                return None;
            }
            Some(Self {
                waiting: Slots::new(MAX_WAITING),
            })
        }
    }

    /// Shows `notice`; with `wait`, blocks until it's clicked, closed or
    /// gone and runs `on_click` on a click.
    fn deliver(notice: &Notice, wait: bool, on_click: OnClick) {
        let mut n = Notification::new();
        n.title(&notice.title)
            .message(notice.body.as_deref().unwrap_or(""));
        if wait {
            n.wait_for_click(true);
        } else {
            n.asynchronous(true);
        }
        match n.send() {
            Ok(NotificationResponse::Click | NotificationResponse::ActionButton(_)) if wait => {
                on_click()
            }
            Ok(_) => {}
            Err(err) => tracing::warn!(%err, "failed to show a notification"),
        }
    }

    impl Notifier for MacNotifier {
        fn show(&self, notice: Notice, on_click: OnClick) -> bool {
            let slot = self.waiting.take();
            let wait = slot.is_some();
            let spawned = std::thread::Builder::new()
                .name("notification".into())
                .spawn(move || {
                    let _slot = slot;
                    deliver(&notice, wait, on_click);
                });
            if let Err(err) = &spawned {
                tracing::warn!(%err, "failed to start a notification thread");
            }
            wait && spawned.is_ok()
        }

        #[allow(unsafe_code)]
        fn withdraw(&self, notice: &Notice) {
            objc2::rc::autoreleasepool(|_| {
                // SAFETY: plain `NSUserNotificationCenter` / `NSArray` /
                // `NSString` messages on objects the center hands out; the
                // array (autoreleased, inside this pool) keeps every
                // notification alive while it is removed.
                unsafe { withdraw_delivered(notice) }
            });
        }
    }

    /// Removes the delivered notifications that say what `notice` says. The
    /// crate gives them random identifiers, so title and text are what
    /// identify them; a waiting thread then sees its notification gone and
    /// ends.
    #[allow(unsafe_code)]
    unsafe fn withdraw_delivered(notice: &Notice) {
        use objc2::msg_send;
        use objc2::runtime::{AnyClass, AnyObject};

        let Some(class) = AnyClass::get(c"NSUserNotificationCenter") else {
            return;
        };
        let center: *mut AnyObject = unsafe { msg_send![class, defaultUserNotificationCenter] };
        if center.is_null() {
            return;
        }
        let delivered: *mut AnyObject = unsafe { msg_send![center, deliveredNotifications] };
        if delivered.is_null() {
            return;
        }
        let count: usize = unsafe { msg_send![delivered, count] };
        let body = notice.body.as_deref().unwrap_or("");
        let mut gone = Vec::new();
        for i in 0..count {
            let n: *mut AnyObject = unsafe { msg_send![delivered, objectAtIndex: i] };
            let title = unsafe { text(msg_send![n, title]) };
            let message = unsafe { text(msg_send![n, informativeText]) };
            if title == notice.title && message == body {
                gone.push(n);
            }
        }
        for n in gone {
            let () = unsafe { msg_send![center, removeDeliveredNotification: n] };
        }
    }

    /// An `NSString` as UTF-8; nil is empty.
    #[allow(unsafe_code)]
    unsafe fn text(s: *mut AnyObject) -> String {
        use objc2::msg_send;
        if s.is_null() {
            return String::new();
        }
        let p: *const std::ffi::c_char = unsafe { msg_send![s, UTF8String] };
        if p.is_null() {
            return String::new();
        }
        unsafe { std::ffi::CStr::from_ptr(p) }
            .to_string_lossy()
            .into_owned()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::slots::Slots;
    use super::*;

    /// Keeps the click callback so the test can "click".
    #[derive(Default)]
    struct FakeNotifier {
        shown: Mutex<Vec<(String, Option<String>, OnClick)>>,
        withdrawn: Mutex<Vec<Notice>>,
    }

    impl Notifier for FakeNotifier {
        fn show(&self, notice: Notice, on_click: OnClick) -> bool {
            self.shown
                .lock()
                .unwrap()
                .push((notice.title, notice.body, on_click));
            true
        }

        fn withdraw(&self, notice: &Notice) {
            self.withdrawn.lock().unwrap().push(notice.clone());
        }
    }

    #[test]
    fn a_space_keeps_one_notification_the_newest() {
        let notifier = FakeNotifier::default();
        let last = SpaceNotices::default();
        let notice = |title: &str| Notice {
            title: title.into(),
            body: None,
        };
        let window = FakeWindow::default();
        notify_space(&notifier, &last, window.clone(), "a".into(), notice("A"));
        notify_space(&notifier, &last, window.clone(), "b".into(), notice("B"));
        // Nothing replaced yet: two spaces, two notifications.
        assert!(notifier.withdrawn.lock().unwrap().is_empty());

        notify_space(
            &notifier,
            &last,
            window.clone(),
            "a".into(),
            notice("A: question"),
        );
        assert_eq!(*notifier.withdrawn.lock().unwrap(), [notice("A")]);
        assert_eq!(notifier.shown.lock().unwrap().len(), 3);
        notify_space(&notifier, &last, window, "a".into(), notice("A done"));
        assert_eq!(
            *notifier.withdrawn.lock().unwrap(),
            [notice("A"), notice("A: question")]
        );
    }

    #[derive(Clone, Default)]
    struct FakeWindow(Arc<Mutex<Vec<String>>>);

    impl SpaceWindow for FakeWindow {
        fn focus(&self) {
            self.0.lock().unwrap().push("focus".into());
        }
        fn open_space(&self, space: &str) {
            self.0.lock().unwrap().push(format!("open {space}"));
        }
    }

    #[test]
    fn a_click_focuses_the_window_then_opens_the_space() {
        let notifier = FakeNotifier::default();
        let window = FakeWindow::default();
        let notice = Notice {
            title: "fix-login: turn finished".into(),
            body: None,
        };

        assert!(notify_space(
            &notifier,
            &SpaceNotices::default(),
            window.clone(),
            "sp1".into(),
            notice
        ));
        // Shown, nothing happens until the click.
        assert!(window.0.lock().unwrap().is_empty());

        let (title, body, click) = notifier.shown.lock().unwrap().pop().unwrap();
        assert_eq!(title, "fix-login: turn finished");
        assert_eq!(body, None);
        click();
        assert_eq!(*window.0.lock().unwrap(), ["focus", "open sp1"]);
    }

    impl UpdateWindow for FakeWindow {
        fn focus(&self) {
            self.0.lock().unwrap().push("focus".into());
        }
        fn restart_to_update(&self) {
            self.0.lock().unwrap().push("restart".into());
        }
    }

    #[test]
    fn the_update_notice_names_the_version_and_a_click_restarts() {
        let notifier = FakeNotifier::default();
        let window = FakeWindow::default();
        assert!(notify_update(&notifier, window.clone(), "0.1.3"));
        assert!(window.0.lock().unwrap().is_empty());

        let (title, body, click) = notifier.shown.lock().unwrap().pop().unwrap();
        assert_eq!(title, "Theodore 0.1.3 is ready");
        assert_eq!(body.as_deref(), Some("Click to restart into it."));
        click();
        assert_eq!(*window.0.lock().unwrap(), ["focus", "restart"]);
    }

    impl ReportWindow for FakeWindow {
        fn open_issue(&self, url: &str) {
            self.0.lock().unwrap().push(format!("open {url}"));
        }
    }

    #[test]
    fn a_click_on_a_report_notice_opens_its_issue() {
        let notifier = FakeNotifier::default();
        let window = FakeWindow::default();
        let url = "https://github.com/acme/theodore/issues/42";
        let notice = Notice {
            title: "Your report #42 is fixed in #57".into(),
            body: Some("Diff pane is blank".into()),
        };
        assert!(notify_report(&notifier, window.clone(), url.into(), notice));
        assert!(window.0.lock().unwrap().is_empty());

        let (title, _, click) = notifier.shown.lock().unwrap().pop().unwrap();
        assert_eq!(title, "Your report #42 is fixed in #57");
        click();
        assert_eq!(*window.0.lock().unwrap(), [format!("open {url}")]);
    }

    #[test]
    fn a_notifier_without_clicks_says_so() {
        struct Blind;
        impl Notifier for Blind {
            fn show(&self, _: Notice, _: OnClick) -> bool {
                false
            }
        }
        let window = FakeWindow::default();
        let notice = Notice {
            title: "fix: turn failed".into(),
            body: Some("boom".into()),
        };
        assert!(!notify_space(
            &Blind,
            &SpaceNotices::default(),
            window.clone(),
            "sp1".into(),
            notice
        ));
        assert!(window.0.lock().unwrap().is_empty());
    }

    #[test]
    fn waiting_notifications_are_capped_and_free_their_slot() {
        let slots = Slots::new(2);
        let a = slots.take().expect("first");
        let _b = slots.take().expect("second");
        assert!(slots.take().is_none());
        drop(a);
        assert_eq!(slots.used(), 1);
        assert!(slots.take().is_some());
    }
}
