# Zotero DeepSeek Assistant

**English** · [Chinese](README.md)　|　[Download v2.11.0 in English](https://github.com/Loooookk/zotero-deepseek/releases/download/v2.11.0/zotero-deepseek-2.11.0-en.xpi) · [Installation](#installation) · [Releases](https://github.com/Loooookk/zotero-deepseek/releases)

Read a paper in Zotero, check the evidence behind an answer, and bring it into a literature review. As new papers appear, you can follow the same research question and pick up the discussion on another computer.

| What you want to do | How the assistant helps |
| --- | --- |
| [Read a paper closely](#a-reading-history-for-each-pdf) | Keep questions, quoted passages and follow-ups with each PDF. Jump back to the page behind an answer. |
| [Review a body of work](#from-a-library-to-a-research-project) | Find papers across collections, compare methods in an evidence matrix and draft a review with citations. |
| [Follow new research](#follow-new-research) | Track terms and journals, see why a paper matched and check whether an arXiv preprint has been published. |
| [Back up and sync your work](#back-up-and-sync-your-work) | Export a local backup or sync selected records through storage you control. Choose a different model on each computer. |

**New in v2.11.0** — Choose how the assistant uses figures across tasks. You can work with text alone, select relevant pages or analyze a PDF page by page. Each answer shows which pages contributed visual evidence and how many page analyses were reused.

The plugin targets Zotero 9–11. The screenshots show the English edition with a simulated research project on urban cooling. The papers and measurements are illustrative.

## A reading history for each PDF

Open a PDF and click the wand in the reader sidebar. Start with a passage or ask a question about the paper.

> How much cooler was the air under the trees than in the sun? Show both measurements and cite the page.
>
> Can we expect the same difference throughout the summer?

In the example, the first answer points to two readings taken at 2 p.m. The follow-up reveals a limitation that matters for the review. The authors measured one street on one day. Click a page reference to check the figure and its caption.

![View the PDF and the two follow-up questions in the reader](docs/reader-sidebar.en.png)

The article and its supplement each have their own conversation, even when both PDFs belong to one Zotero item. Reopen either attachment to continue where you left off.

- **Explore two lines of inquiry.** Branch from an answer to discuss the measurement method in one thread and the limits of the conclusion in another.
- **Keep useful evidence.** Bookmark an answer by topic, save a single exchange or the conversation as a Zotero note, or attach an explanation to a selected passage as an annotation.
- **Check a figure.** With an image-capable model, open **Settings → Visual Analysis**. Smart selection suggests pages based on the question, figure numbers and local PDF text. Review the thumbnails, add or remove pages, continue with text only, or cancel. To share a smaller region, select it with the figure question tool.

Visual analysis sends **whole selected pages** to the chosen model. Page preview is on by default. Full-document mode works in batches and can increase cost and latency. Review the page list beneath the answer and check values, axes and units against the PDF.

## From a library to a research project

> Which papers in my library measured urban cooling in the field? Can I compare the cooling from street trees with the cooling from green roofs?

Open **Tools → DeepSeek Assistant → Library Q&A** or click the bookshelf in the reader. Library discussions have their own history, separate from the chats attached to individual PDFs.

### Find papers across collections

Start with the entire library and open **Filters → AI Paper Selection**. Describe your question and run a local search across titles, abstracts and tags. This step works without a model key. You can also ask a model to suggest search terms or screen the candidates. Review what will be sent and the estimated usage before confirming screening.

Check the reasons for each recommendation and select papers across result pages. Add them to a new or existing project. One paper can belong to several projects without moving it out of its Zotero collection.

![See the screening results and the reasons for each recommendation](docs/discovery.en.png)

### Compare the evidence

Choose **Use for Q&A** in the project. By default, project Q&A includes every paper that passes the current filters. Each contributes its metadata and available excerpts. Check the sources before sending one question across the project. **Quick Q&A** selects a smaller set by relevance. For a separate analysis of each paper, choose **Filters → Q&A Scope → All Filtered Papers · Analyze Individually** and review the preview.

In our example, street trees reduced the measured temperature by 3 °C and a green roof reduced it by 2 °C. The first paper measured **air temperature**. The second measured **roof surface temperature**. The numbers alone cannot tell us which intervention cools the air more effectively.

![Compare the answer with its two source passages](docs/project.en.png)

| Research tool | A practical use |
| --- | --- |
| Evidence matrix | Give each paper a row and compare the measured variable, control, observation period, effect size and limitations. Search again for evidence in a single cell. |
| In-Depth Research | Extract methods and findings paper by paper, then draft a cited synthesis. Resume saved progress after an interruption. |
| Citation check | Test a proposed claim against the original passages. Identify direct or indirect support, conflicts and gaps in the evidence. |

### Add the next batch

Search recent imports, skip papers already in the project and add the relevant results. **New Only** finds papers that still need analysis, including older additions you have yet to review. Existing discussions, matrices, saved figures and reviews stay with the project.

## Follow new research

> Has anyone measured street temperatures during a heat wave since I drafted my review? Did the preprint I cited last year appear in a journal?

Open **Tools → DeepSeek Assistant → Research Updates** and choose a project.

1. **Define what matters.** Add public search terms, journals or feeds. Under **Tracking Settings → Priority Keywords**, put phrases such as `street tree shade` and their variants on separate lines. Matching happens locally by default. You decide whether to include those terms in online searches.
2. **Inspect the match.** Check manually or schedule checks while Zotero is running. Review the matching title, abstract or keyword. Results backed only by a full-text index remain separate until verified. Read the source, bookmark it, request an AI review or add the paper to your project.
3. **Follow a preprint to publication.** Review the journal and DOI before linking an arXiv record to its published version. The project groups the two records as one study and preserves the original PDF, annotations and chats. With both files available locally, preview and copy selected text annotations that can be located in the journal version. You can also compare the two versions with AI.

![See the tracking list and the text that triggered a match](docs/research-tracking.en.png)

Combine arXiv, Crossref, OpenAlex, Semantic Scholar and journal RSS or Atom feeds. Check the collection log for failures or unfinished searches, search a past date range and test coverage against papers you already know. Sources differ in coverage and indexing speed. A successful check can still miss relevant papers.

## Back up and sync your work

> I started this review on my office computer. Can I reopen the same discussion at home and use a different model?

Yes. **Tools → DeepSeek Assistant → Data and Backup** lets you keep a local copy, choose what to sync and check whether both devices have the same records.

**For a local backup**, create and verify a snapshot. Export it as a ZIP and keep a copy on a private backup drive. To restore, import a trusted ZIP, review the contents and schedule the restore for the next startup. You can recover a deleted project separately from the project recycle bin.

![View a local snapshot](docs/data-backup.en.png)

**To continue on another computer**, sync your personal library with the same Zotero account on both devices. Select the same destination and enable assistant sync on each device. Choose the records to share, including PDF chats and quoted passages, library conversations, projects, evidence matrices, reviews and research tracking history. The default interval is five minutes while Zotero is running. Each device has its own schedule.

| Destination | How it works |
| --- | --- |
| Zotero’s WebDAV settings | Reuse a verified HTTPS WebDAV service such as Nutstore. The server must allow the assistant to create its own directory. |
| Separate WebDAV service | Use a different HTTPS WebDAV endpoint for assistant records and keep PDFs where they are. |
| Zotero Storage | Transfer snapshots as stored attachments in your personal library. These count toward your storage quota. |
| Private synced folder | Select the corresponding local folder on each device. Your cloud drive client transfers the files. |
| Local only | Keep local records and manual backups with assistant sync turned off. |

![View the sync destinations and data categories](docs/data-sync.en.png)

After the records arrive, open the same PDF attachment or project. You can use ChatGPT on one computer and DeepSeek on another. When switching providers, choose whether to include prior context. Model settings, sign-in credentials and API keys stay on each device.

**If the devices disagree**, use sync diagnostics to check the account, collection hierarchy, attachments and assistant records separately. Zotero manages library items, collections and file transfers. Back up your Zotero database, PDFs and original annotations separately from the assistant’s records.

## Installation

Choose one edition per Zotero profile. Both editions share the same plugin ID. Installing the other edition switches the interface language and future updates follow that edition. Existing paper titles, saved answers, project names and custom prompts stay in their original language.

1. [Download zotero-deepseek-2.11.0-en.xpi](https://github.com/Loooookk/zotero-deepseek/releases/download/v2.11.0/zotero-deepseek-2.11.0-en.xpi). In Zotero, open **Tools → Plugins**, click the gear and choose **Install Plugin From File**. Select the XPI. If you already use the plugin, back up your work and install over the existing version to retain your settings and history.
2. Open **Tools → DeepSeek Assistant → Settings**. Add a model profile and save it. Options include ChatGPT subscription sign-in, DeepSeek, OpenAI and compatible APIs, and local models. Local catalog search and keyword matching work without a model key.
3. Open a PDF to ask your first question, or choose **Library Q&A**, **Research Updates** or **Data and Backup** from the assistant menu.

### Updates

Enable automatic plugin updates in Zotero or choose **Tools → Plugins → Gear → Check for Updates**. The English edition checks its own update feed. To switch from the Chinese edition, install the English XPI once. If Zotero cannot reach GitHub, you can install a downloaded XPI manually.

## Privacy and usage

Online literature searches send queries to the selected sources. Depending on the task, a remote model may receive questions, conversation context, bibliographic records, excerpts or selected page images. Background reviews do not send images by default. Image analysis and large reviews may incur additional charges. Check important claims against the original sources.

Local records and ZIP exports contain readable research material. Sync files are not end-to-end encrypted. Use private storage you trust. Keep the active Zotero database outside cloud-synced folders.

[Build the English edition](scripts/i18n/README.md) · [Detailed guide in Chinese](docs/guide.md) · [Third-party licenses](content/vendor/LICENSES.txt) · MIT
