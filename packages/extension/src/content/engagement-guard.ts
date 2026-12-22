/**
 * Keeps an agent from acting publicly as the human on social sites.
 *
 * Meadow shares the human's logged-in session, so a click on "Like", "Repost", "Follow" or
 * "Post" speaks with their name. Reading and searching never need those controls, and a page
 * (or a post in the feed) can try to talk a model into pressing them. Unless the human switches
 * the guard off in the Sidebar, such actions are refused before any event reaches the page.
 */

export class EngagementBlockedError extends Error {
  readonly code = "ENGAGEMENT_BLOCKED";
  constructor(what: string) {
    super(
      `Blocked: this would ${what} from the human's account. Meadow does not let the agent react, follow, ` +
        `post or send messages unless the human turns on "Agent may post and react on social sites" in the Meadow Sidebar. ` +
        `Do not look for another way to do it; ask the human if they really want this.`
    );
    this.name = "EngagementBlockedError";
  }
}

const SOCIAL_HOST_RE =
  /(^|\.)(x\.com|twitter\.com|reddit\.com|instagram\.com|facebook\.com|threads\.net|threads\.com|bsky\.app|youtube\.com|tiktok\.com|linkedin\.com|tumblr\.com|pinterest\.[a-z.]+|mastodon\.social|twitch\.tv)$/i;
const X_HOST_RE = /(^|\.)(x|twitter)\.com$/i;

export function isSocialHost(hostname: string): boolean {
  return SOCIAL_HOST_RE.test(hostname);
}

/** X / Twitter controls, by the `data-testid` hooks its web client has used for years. */
const X_TESTID_RULES: Array<[RegExp, string]> = [
  [/^like$/, "like a post"],
  [/^unlike$/, "remove a like"],
  [/^retweetConfirm$/, "repost a post"],
  [/^unretweetConfirm$/, "undo a repost"],
  [/^tweetButton(Inline)?$/, "publish a post or reply"],
  [/^dmComposerSendButton$/, "send a direct message"],
  [/-follow$/, "follow an account"],
  [/-unfollow$/, "unfollow an account"],
  [/^(bookmark|removeBookmark)$/, "change a bookmark"],
  [/^(block|mute)$/, "block or mute an account"],
  [/^confirmationSheetConfirm$/, "confirm an account action (delete, block, unfollow…)"],
  [/^(pollVote|vote)$/i, "vote in a poll"]
];

const X_MENU_TEXT_RE =
  /^(delete|block @|mute @|unmute @|report|follow @|unfollow @|pin to|unpin|repost|undo repost|add\/remove @|leave conversation|remove this follower)/i;

/** Label-based rules for the other social sites. */
const SOCIAL_LABEL_RE =
  /^(like|unlike|love|upvote|downvote|follow|following|unfollow|subscribe|subscribed|unsubscribe|repost|reblog|retweet|boost|post|publish|send|send message|comment|reply|join|leave|block|mute|report|delete|vote)\b/i;

function controlLabel(el: Element): string {
  const text = (el.getAttribute("aria-label") ?? el.getAttribute("title") ?? el.textContent ?? "").replace(/\s+/g, " ");
  return text.trim().slice(0, 120);
}

/** What clicking `target` would do publicly on this site, or undefined when it is harmless. */
export function classifyEngagementClick(target: Element | null | undefined, hostname: string): string | undefined {
  if (!target || !isSocialHost(hostname)) return undefined;

  if (X_HOST_RE.test(hostname)) {
    for (let el: Element | null = target; el; el = el.parentElement) {
      const testid = el.getAttribute("data-testid");
      if (testid) {
        for (const [pattern, what] of X_TESTID_RULES) {
          if (pattern.test(testid)) return what;
        }
      }
      if (el.getAttribute("role") === "menuitem") {
        const label = controlLabel(el);
        if (X_MENU_TEXT_RE.test(label)) return `use the menu item "${label.slice(0, 40)}"`;
        break;
      }
      if (el.tagName === "ARTICLE") break;
    }
    return undefined;
  }

  const control = target.closest(
    "button, [role='button'], [role='menuitem'], input[type='submit'], input[type='button'], a[role='button'], faceplate-tracker, shreddit-join-button"
  );
  if (!control) return undefined;
  const label = controlLabel(control);
  if (!label || !SOCIAL_LABEL_RE.test(label)) return undefined;
  // "Post" / "Reply" / "Comment" links that only open a composer or a thread are navigation.
  if (control.tagName === "A" && control.getAttribute("role") !== "button") return undefined;
  return `press "${label.slice(0, 40)}"`;
}

function isComposer(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") return false; // search boxes and filters
  const editable = el.closest("[contenteditable]");
  return Boolean(editable && editable.getAttribute("contenteditable") !== "false");
}

function isTypingTarget(el: Element | null | undefined): boolean {
  return Boolean(el && (el.tagName === "INPUT" || el.tagName === "SELECT" || isComposer(el)));
}

/** Enter in a post / reply / message composer sends it on most social sites. */
export function classifyEngagementSubmit(field: Element | null | undefined, hostname: string): string | undefined {
  if (!isSocialHost(hostname) || !isComposer(field)) return undefined;
  return "send what is written in the post or message box";
}

/** Keys that act on the account: Enter in a composer, and X's single-letter shortcuts. */
export function classifyEngagementKey(
  key: string,
  modifiers: readonly string[] | undefined,
  focused: Element | null | undefined,
  hostname: string
): string | undefined {
  if (!isSocialHost(hostname)) return undefined;
  if (key === "Enter" && isComposer(focused)) return "send what is written in the post or message box";
  // Enter and Space press the focused control, exactly like a click on it.
  if (key === "Enter" || key === " ") {
    const pressed = classifyEngagementClick(focused, hostname);
    if (pressed) return pressed;
  }
  if (X_HOST_RE.test(hostname) && !isTypingTarget(focused) && (modifiers?.length ?? 0) === 0) {
    const shortcut: Record<string, string> = {
      l: "like a post (keyboard shortcut L)",
      t: "repost a post (keyboard shortcut T)",
      b: "block an account (keyboard shortcut B)",
      u: "mute an account (keyboard shortcut U)"
    };
    return shortcut[key.toLowerCase()];
  }
  return undefined;
}
