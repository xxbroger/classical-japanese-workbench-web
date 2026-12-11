# Classical Japanese Workbench — User Guide

Welcome! **Classical Japanese Workbench** is a self-contained reading and annotation workspace for Classical Japanese and Kanbun texts (*setsuwa*, *nikki*, *monogatari*, *engi*, *waka*, and more). It runs right inside your web browser—no installation, no account, and no internet connection required.

---

## 1. Opening the App

1. Save the file **`Classical-Japanese-Workbench.html`** somewhere easy to find (such as your **Desktop** or **Documents** folder).
2. **Double-click** the file to open it in your web browser.
   - **Google Chrome** or **Microsoft Edge** are recommended (they support automatic backup syncing and one-click dictionary folders).
   - **Safari** and **Firefox** also work great.
3. That's it—you can bookmark the open tab so it's always one click away.

> **Where is my work saved?**  
> Everything you write is saved **automatically inside the browser on your own computer**. Nothing is uploaded to the internet. Because each browser keeps its own separate storage (Chrome and Safari do not share data), always open the app in the **same browser**, and save an occasional backup file (see Section 8).

---

## 2. Finding Your Way Around

- **Left Panel (Library):** Your folders and texts. Click any text to open it, or organize works into folders and subfolders.
- **Center Area (Reading View):** Displays your text in traditional **vertical (`縦書き`)** or **horizontal (`横書き`)** layout. You can switch between up to three aligned layers:
  - **原文** (Original text)
  - **書き下し** (Optional *kakikudashi* reading layer)
  - **English** (Translation layer)
- **Side Panels (Top-Right Buttons):** Open the **Notes & Comments** panel, the **Dictionary** panel, or **Settings** whenever you need them.

---

## 3. Reading & Searching a Text

- **Vertical / Horizontal Toggle:** Switch between `縦書き` (default) and `横書き` from the top toolbar.
- **Furigana Display:** Toggle between showing **All** furigana, showing them only on **Hover**, or turning them **Off**.
- **Kunten Toggle:** Show or hide *kaeriten* and *okurigana* (useful for reading a Kanbun text as plain *hakubun*).
- **Smart Search (`⌘F` on Mac / `Ctrl+F` on Windows):** Searches the current text or your entire library. It automatically matches old and new kanji forms—searching `極楽` will also find `極樂`, and vice versa.

---

## 4. Adding or Opening Texts

You can bring texts into your library in three easy ways:

1. **Type or paste a new text:** Click **`+ Text`** at the bottom-left of the Library panel, give it a title, and paste your text.
2. **Open a `.md` text someone sent you:** Click **`+ Text`** → **`Import .md File…`** and choose the file.
3. **Drag and drop:** Simply drag any `.md` text file or `.json` backup file from your computer and drop it anywhere onto the app window.

**Keeping your library in a folder (a "vault", like Obsidian).** In Chrome or Edge, open **Settings → Library Vault → Open or Create Vault…** and choose a folder (an empty one to create a new vault from your current library — e.g. inside iCloud Drive or Dropbox — or an existing vault to open it). From then on everything lives there as ordinary files:

```
My Vault/
  My Library/                 ← each Library is a folder
    日本霊異記/                ← folders (can be nested)
      上巻 序/                 ← each text is a folder…
        text.md               ← …with the text (readable Markdown; full data embedded)
        Edition Scan.pdf      ← …and its attachments beside it
```

- Your edits are saved into the vault as you work. Renaming or moving a text renames or moves its folder (attachments included). Deleted texts go to the hidden `.workbench/trash` folder, never straight to oblivion.
- **Changes made outside the app** (in Finder, by a sync service, or on another computer) are picked up when you switch back to the app, or with **↻** next to the vault name. Renaming a text's folder in Finder renames the text; dropping a `.md` file into a folder adds it as a new text. (Edit the text itself inside the app — the readable part of `text.md` is a view; the app reads the embedded data.)
- When you open the app in a new session, it shows **Open your library vault** — click **Open Vault** and choose **Allow** (or **Allow on every visit** so it won't ask again).
- **Stop Using Vault…** returns to keeping the library in the browser (nothing in the folder is deleted). Safari and Firefox can't use vaults; they keep the library in the browser.

**Organizing the sidebar.** The left panel is a file tree with four layers: **Libraries → Folders (can be nested) → Texts → Attachments**. Click the small arrow (or the row) to expand or collapse any layer; the app remembers what you left open.

- **New Library:** click **＋** next to *Libraries* at the top of the panel. **New folder / text:** use **Folder** and **Text** at the bottom, or hover a library or folder and click **＋**.
- **Hover any row** for quick buttons (📎 attach files to a text, **⋯** for more), or **right-click** it for the full menu (rename, move up/down, expand/collapse all, delete…).
- **Drag to reorganize:** drag texts or folders onto a folder or library (even into another library), drag libraries to reorder them, and drag attachments to reorder them or move them to another text. Deleting a library or folder never deletes texts — they move up a level.

---

## 5. Editing Sentences & Philological Markup

Click **any sentence** in the reading view to open it in the side-by-side **Sentence Editor**, where you can edit the **原文**, **書き下し**, and **English** layers together.

You don't need to memorize special codes—use the **toolbar buttons** right above the editor box:

| Feature | Button | What to Type | How It Looks |
| --- | --- | --- | --- |
| **Furigana** | **`+振仮名`** | `漢字（ふりがな）` or `二百三十六｜歳（さい）` | Small ruby readings above/beside the kanji. Place `｜` (or `\|`) right before the ruby base when furigana belongs only to part of a consecutive kanji run—highlighting those characters and clicking **`+振仮名`** inserts `｜` automatically. Regular parentheses that aren't kana readings (like `（延暦六年）`) stay normal parentheses. |
| **Inline Split Note (`割注`)** | **`+割注`** | `((［考］恐有\|脱字))` or `((考恐有脱字))` | Traditional double-column inline note. Use `\|` to choose the exact column split, or leave it out to split automatically. Putting `［考］` or `[考]` draws a neat square box around the character. |
| **Alternative Readings (`訓読`)** | **`+訓読`** | `[[訓1\|訓2]]` | Clickable reading chip—click it in the reading view to switch between readings. |
| **Textual Variants (`校異`)** | **`+校異`** | `{{本文\|校異注}}` | Underlined text—click it to pop up the variant note. |
| **Kaeriten (Kanbun)** | — | `^レ`, `^一`, `^二`, `^上`, `^下`, `^一レ` | Positioned neatly at the lower-left of the preceding kanji. |
| **Okurigana (Kanbun)** | — | `_ズ`, `_テ`, `_ナリ` | Positioned neatly at the lower-right of the preceding kanji. |

---

## 6. Highlighting & Writing Notes

Drag your mouse across any word or phrase in the reading view to highlight it and attach a note:

- **Editorial Note:** For scholarly footnotes, commentary, and citations. These **are included** when you export to Word or Markdown.
- **Comment:** For private questions, reminders, or reading-group memos. These stay in the app and **are excluded** from Word exports.

---

## 7. Using Your Own Dictionaries (Optional)

If you have offline dictionary files in **MDict format (`.mdx` / `.mdd`)** on your computer (such as classical Japanese or kanbun dictionaries), you can search them right inside the app:

1. Click **Dict** in the top toolbar → **Manage**.
2. Click **`+ Add Dictionary Folder…`** (Chrome/Edge) or **`+ Add .mdx / .mdd Files…`** and select your dictionary folder or files. Your files are read-only and never modified.
3. Highlight any word in your text and press **`⌘D`** (Mac) or **`Ctrl+D`** (Windows) to pop up its definition.
4. Click **`+ Add to Note`** inside a dictionary entry to save the definition directly into a note on that word.

---

## 7½. Attaching PDFs & Manuscript Scans, and Reading Single Characters

You can keep the PDF edition or manuscript photos of each text right beside it:

1. Click **Attachments** in the top toolbar (or press **`⌥4`** / **`Alt+4`**), then **`+Attachment`** — or simply **drag PDF or image files** onto the viewer or onto a text in the Library sidebar.
2. Turn pages with **◀ ▶** (Japanese **右開き** or Western **左開き**), show a two-page spread with **見開き**, zoom with the scroll wheel or trackpad, and rotate with **⟳**.
3. **Pin a paragraph to a page** with **📌 Pin** (or the page box in the sentence editor). With **連動 Sync** on, clicking a pinned paragraph jumps the viewer to its page.
4. **Read a hard character:** click **🔍 Inspect**, then drag a box around one character or a short column. The app reads it with **Custom v3** or **NDL Lite** — the first time, it asks you to choose the model file(s) (`koten-parseq-custom-v3.onnx`, `parseq-ndl-32x384-tiny-10.onnx`); they are remembered afterwards. Click **Insert** to put the reading into the open sentence editor, or **辞書** to look it up.
5. **Save Pair** stores the crop with your corrected reading. Export them any time under **Settings → Attachments & Crop OCR → Export Pairs (.zip)** for model training.

**Where are the files kept?** Nothing is ever uploaded. You choose between two places under **Settings → Attachments & Crop OCR → Attachment Storage**:

- **This browser** (default, every browser): files live inside the browser's private storage on this computer. They are **not** in the `.json` backup, so use **`Export ▾` → `Back Up All Attachments (.zip)…`** now and then.
- **A folder on your computer** (Chrome / Edge — recommended for large libraries): click **Use a Folder…** and pick a folder (for example one in iCloud Drive or Dropbox). Your attachments are moved into it and saved as ordinary files in `Folder / Text Title /` sub-folders, so you can open, back up, or sync them like any other files. You can also drop PDFs (or a folder of page images) into a text's folder in Finder / Explorer and click **↻ Scan Folder** in *Manage Attachments*. Tip: choosing the Mac app's **Library Sources** folder lets both apps share the same files.
  - For privacy, Chrome asks again for permission to use the folder in a new session: click **Reconnect Folder** (in the sidebar or viewer) and choose **Allow** — or **Allow on every visit** if offered.
  - **Use Browser Storage…** switches back (files are copied into the browser; the folder is left as is).

If you import a backup that came from the Mac app, its attachments show **"File needed"** until you click **Locate PDF / Image Files…**, restore a .zip, or point the app at the Mac's *Library Sources* folder.

---

## 8. Exporting to Word, Sharing Texts & Saving Backups

All export and backup tools are under the **`Export ▾`** menu in the top toolbar:

- **Export Word (`.docx`):** Creates a formatted Microsoft Word document. You can choose vertical (`縦書き`) or horizontal (`横書き`) layout for the Japanese text, and your Editorial Notes become real Word footnotes (with `割注` formatted as double-column inline notes).
- **Share a Single Text (`Export Markdown (.md)`):** Saves the current text—along with all its layers, highlights, and notes—as a single `.md` file. Email that file to a colleague, and they can drop it straight into their Workbench.
- **Save Full Backup (`.json`):** Saves your **entire library** (all folders, texts, and notes) into one backup file. Saving a backup copy every week or after a big work session is the best way to protect your work.
- **Auto-Sync Backup (Chrome / Edge):** Open **`Export ▾` → `Browser Storage & Snapshots…`** to link a `.json` file on your computer (for example, inside OneDrive, iCloud Drive, or Dropbox) so your changes back up automatically.
- **Importing a Backup Safely:** When you import a `.json` backup file, the app asks whether you want to:
  - **Merge & Keep Existing** *(recommended)* — adds the imported texts to your library without deleting anything you already have.
  - **Replace Entire Library** — replaces everything with the backup file.
  - Either way, the app automatically saves a **safety snapshot** right before importing, so you can always undo it under **`Browser Storage & Snapshots…`**.

---

## 9. Handy Keyboard Shortcuts

| Action | Mac | Windows |
| --- | --- | --- |
| Search text or library | `⌘F` | `Ctrl+F` |
| Look up selected word in dictionary | `⌘D` | `Ctrl+D` |
| Open / close Dictionary panel | `⌥⌘D` | `Ctrl+Alt+D` |
| Show / hide Notes & Comments | `⌥⌘N` | `Ctrl+Alt+N` |
| Show / hide Library sidebar | `⌃⌘S` | `Ctrl+Alt+S` |
| Show / hide `書き下し` layer | `⇧⌘K` | `Ctrl+Shift+K` |
| Show / hide Attachments viewer | `⌥4` | `Alt+4` |
| Attach / manage attachments | `⌥⌘O` | `Ctrl+Alt+O` |
| Export to Microsoft Word (`.docx`) | `⇧⌘E` | `Ctrl+Shift+E` |
| Export single text (`.md`) | `⇧⌘M` | `Ctrl+Shift+M` |
| Save full backup (`.json`) | `⌘S` | `Ctrl+S` |
| Open / import a `.md` or `.json` file | `⌘O` | `Ctrl+O` |

---

## 10. A Note on the Optional AI Panel

You may notice an **AI** button in the top toolbar. It is **completely optional**—you never have to touch it to read, edit, annotate, look up words, or export to Word. If you ever want AI assistance (such as drafting translations or transcribing scanned PDFs), you can connect your own AI account key under **Settings** (`⌘,` / `Ctrl+,`).
