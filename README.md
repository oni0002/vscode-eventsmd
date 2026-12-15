# Markdown Events Timeline

Shows your project's `events.md` as a timeline. Open it with the calendar icon in the editor title bar, or run `events-md: Open Timeline`.

## Format

```
## Section
- START[/END]: Title #tag
  - Details and [links](path/to/file.md)
```

| Part | Written as |
| --- | --- |
| `START` | `YYYY-MM-DD` |
| `END` as a date (inclusive) | `YYYY-MM-DD`, or `MM-DD` / `DD` for the next such date from `START` |
| `END` as a duration (includes `START`) | `2d`, `3w`, `1M`, `1y` |

Tags go at the end of the line. Code blocks and other text are ignored.

## Example

```markdown
## Development
- 2026-12-01/3w: Build the timeline view #dev #design
- 2026-12-14: First version #milestone
  - See the [notes](docs/notes.md)

## Release
- 2027-01-12/29: Testing #test
- 2027-02-01/1M: Collect feedback
```

![Timeline of the example above](images/timeline.png)

## Timeline Controls

| Mouse | Action |
| --- | --- |
| Drag, Shift+Wheel | Scroll |
| Ctrl+Wheel | Zoom |
| Hover an event | Show details |
| Click an event | Keep the details open |
| Double-click an event | Go to its line |
| Click a section name | Collapse or expand |

The filter button next to the search box filters by tag and hides past events.

## Settings

`eventsmd.filePath` sets the file to show, relative to the workspace root or absolute. The default is `events.md`.

Date and tag colors in the editor follow your theme. To change them:

```json
"editor.semanticTokenColorCustomizations": {
  "rules": { "eventDate:markdown": "#808080", "eventTag:markdown": "#4ec9b0" }
}
```

---

Icons: [Codicons](https://github.com/microsoft/vscode-codicons) (CC BY 4.0)
