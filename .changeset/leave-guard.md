---
'synqable': minor
---

`sync.options.askBeforeLeaving: false` stops the browser asking before the page is left while a change is saved here but not sent yet. The default still asks.

Pending changes are saved and sent at once when the tab is hidden or closed (`syncOnHidden`, on by default).

Fixes to when the browser asks: saving data pulled from another device no longer asks, a change still waiting for its save now does, and a change made during a push stays pending (`hasPendingSync`) until it is sent itself.
