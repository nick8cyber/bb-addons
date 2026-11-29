---
name: remote-pills
description: Format cross-instance BB thread links so Remote Thread Pills renders them as native rounded mention chips.
---

# Remote Thread Pills

Any Markdown link to a remote BB thread (`https://<host>/projects/<projectId>/threads/thr_<id>` or `#msg=<seq>`) is automatically styled as BB's native rounded mention pill (`.prompt-mention-pill` with the `UserRound` icon and theme variables).

Write remote thread links as clean Markdown links without backticks:

```markdown
[work · thr_demo01](https://work.getbb.app/projects/proj_demo01/threads/thr_demo01)
```

Never wrap the raw URL in standalone backticks (`` `https://...` ``), as inline code without a Markdown link is not an `<a>` element and cannot be clicked.
