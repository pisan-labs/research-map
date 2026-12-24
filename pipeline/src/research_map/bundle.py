"""Assemble the page data and inline everything into one HTML file."""

from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path
from urllib.parse import quote

import numpy as np

from .roster import Person
from .text import Doc

SPARSE_WORDS = 25  # fewer words of profile text than this ...
SPARSE_WORKS = 6  # ... and fewer works than this -> hollow marker (GTU: < 6 records)

EMAIL = re.compile(r"[\w.+-]+@[\w-]+(\.[\w-]+)+")
# US-style phone numbers with one consistent separator: (425) 352-5000, 425-352-5000, 425.352.5000.
PHONE = re.compile(r"(?<![\d./-])(?:\+?1[ .-]?)?(?:\(\d{3}\) ?\d{3}-\d{4}|\d{3}([.-])\d{3}\1\d{4})(?![\d./-])")
ID_LIKE = re.compile(r"(?<![\d./-])\d{3}-\d{2}-\d{4}(?![\d./-])|(?<![\d./-])\d{11}(?![\d./-])")
URL = re.compile(r"https?://[^\"\s]+")


def scrub(text: str) -> str:
    """Remove e-mail addresses and phone numbers from free text."""
    return PHONE.sub("[phone removed]", EMAIL.sub("[e-mail removed]", text or ""))


def privacy_problems(blob: str) -> list[str]:
    """What the final page data must not contain (GTU checks every release too)."""
    text = URL.sub(" ", blob)  # DOIs and links hold digit runs that are not contact details
    found = [m.group(0) for rx in (EMAIL, PHONE, ID_LIKE) for m in rx.finditer(text)]
    return sorted(set(found))


def work_url(w: dict) -> str:
    return w.get("doi") or f"https://openalex.org/{w['id']}"


def _centroids(xy: np.ndarray, labels: list[int]) -> dict[int, tuple[float, float]]:
    lab = np.array(labels)
    out = {}
    for c in sorted(set(labels)):
        pts = xy[lab == c]
        # Median is steadier than mean when one member sits far away.
        out[c] = (float(np.median(pts[:, 0])), float(np.median(pts[:, 1])))
    return out


def payload(
    *,
    cfg: dict,
    people: list[Person],
    profiles: dict,
    docs: list[Doc],
    xy: np.ndarray,
    broad: list[int],
    fine: list[int],
    broad_labels: dict[int, list[str]],
    fine_labels: dict[int, list[str]],
    terms: list[list[str]],
    nbrs: list[list[tuple[int, float]]],
    listed_areas: dict[str, list[str]],
    model_name: str,
    as_of: str,
    left_off: list[Person] | None = None,
    left_off_docs: list[Doc] | None = None,
    coauthors: dict[str, dict[str, int]] | None = None,
    near_cutoff: float = -1.0,
    openalex_ids: dict[str, list[str]] | None = None,
    page_pubs: int = 60,
) -> dict:
    listed_by_person: dict[str, list[str]] = {}
    for area, ids in listed_areas.items():
        for i in ids:
            listed_by_person.setdefault(i, []).append(area)

    term_sets = [set(t) for t in terms]
    index = {p.id: i for i, p in enumerate(people)}
    coauthors = coauthors or {}
    openalex_ids = openalex_ids or {}

    def base_row(p: Person, d: Doc) -> dict:
        prof = profiles.get(p.id, {})
        topics = Counter(t for w in d.works for t in w.get("topics", [])[:1])
        return {
            "id": p.id,
            "name": p.name,
            "title": p.title,
            "department": p.department,
            "program": p.program,
            "keywords": scrub(d.fields.get("keywords", "")),
            "interests": scrub(d.fields.get("interests", "")),
            "bio": scrub(prof.get("bio", "")),
            "listed": listed_by_person.get(p.id, []),
            "url": p.profile_url,
            "links": [{"text": t, "href": h} for t, h in prof.get("links", [])],
            "orcid": p.orcid,
            "openalex": openalex_ids.get(p.id, []),
            "n_works": d.n_works,  # all works; "pubs" below may be capped for page size
            # Every publication as [title, year, venue, link]: search records
            # and the card's list (newest first).
            "pubs": [[w["title"], w.get("year"), w.get("venue", ""), work_url(w)] for w in d.works[:page_pubs]],
            "oa_topics": [t for t, _ in topics.most_common(6)],
        }

    rows = []
    for i, (p, d) in enumerate(zip(people, docs)):
        row = base_row(p, d)
        row.update(
            {
                "x": round(float(xy[i, 0]), 4),
                "y": round(float(xy[i, 1]), 4),
                "area": broad[i],
                "topic": fine[i],
                "terms": terms[i][:8],
                "sparse": (d.n_works < SPARSE_WORKS and d.word_count < SPARSE_WORDS) or not d.research_only,
                "near": [
                    {"i": j, "s": round(s, 3), "t": sorted(term_sets[i] & term_sets[j])[:4]}
                    for j, s in nbrs[i]
                    if s >= near_cutoff
                ],
                "coauthors": sorted(
                    ([index[q], n] for q, n in coauthors.get(p.id, {}).items() if q in index),
                    key=lambda x: -x[1],
                ),
            }
        )
        rows.append(row)
    for p, d in zip(left_off or [], left_off_docs or []):
        row = base_row(p, d)
        row.update({"off": True, "terms": [], "sparse": True, "near": [], "coauthors": []})
        rows.append(row)

    def area_rows(labels: list[int], names: dict[int, list[str]]) -> list[dict]:
        cent = _centroids(xy, labels)
        size = Counter(labels)
        return [
            {"id": c, "label": " · ".join(names.get(c, [])), "x": cent[c][0], "y": cent[c][1], "n": size[c]}
            for c in sorted(cent)
        ]

    return {
        "meta": {
            "name": cfg["name"],
            "university": cfg.get("university", ""),
            "as_of": as_of,
            "model": model_name,
            "color_by": cfg.get("color_by", "program"),
            "sources": [d["url"] for d in cfg["directory"]],
            "left_off": [p.name for p in left_off or []],
            "near_cutoff": round(near_cutoff, 3),
            "method": (
                "Each point is a faculty member. A person's vector combines their publications since "
                "2011 from OpenAlex (title and abstract, recent work weighted more), the venues they "
                "publish in, their own description on the public directory and profile pages "
                "(research keywords, interests, bio, dissertation title) and the courses they teach. "
                f"Text is embedded with {model_name}. UMAP places people with similar vectors close "
                "together. Areas are Leiden communities on the nearest-neighbour graph, named by hand from their members' "
                "research where a name has been written, otherwise by distinctive terms. Closest people are shown only when they are closer than 90% of "
                "all pairs."
            ),
        },
        "people": rows,
        "areas": area_rows(broad, broad_labels),
        "topics": area_rows(fine, fine_labels),
    }


def write_html(data: dict, web_dir: Path, out: Path) -> int:
    template = (web_dir / "template.html").read_text(encoding="utf-8")
    css = (web_dir / "map.css").read_text(encoding="utf-8")
    js = (web_dir / "search.js").read_text(encoding="utf-8") + "\n" + (web_dir / "map.js").read_text(encoding="utf-8")
    d3 = (web_dir / "vendor" / "d3.v7.9.0.min.js").read_text(encoding="utf-8")
    # "</" inside inline JSON would end the script tag early.
    blob = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")
    problems = privacy_problems(blob)
    if problems:
        raise ValueError(f"page data contains contact details or ID-like numbers: {problems[:5]}")
    html = (
        template.replace("/*__CSS__*/", css)
        .replace("/*__D3__*/", d3)
        .replace("/*__DATA__*/", blob)
        .replace("/*__JS__*/", js)
        .replace("__ICON__", SITE_ICON)
        .replace("__TITLE__", data["meta"]["name"] + " research map")
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    return len(html.encode())


# Three points of different sizes in the map's own slot colours, placed off any
# grid so they read as a scatter (four evenly spaced dots in blue, red, yellow
# and green would sit too close to Google's mark). Inlined as a data URI on
# every page, so each one stays self-contained and no browser falls back to
# asking the server for /favicon.ico.
_ICON_SVG = (
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>"
    "<circle cx='11' cy='20' r='7' fill='#2a78d6'/>"
    "<circle cx='22' cy='11' r='5' fill='#eb6834'/>"
    "<circle cx='25' cy='24' r='3.5' fill='#1baf7a'/>"
    "</svg>"
)
SITE_ICON = '<link rel="icon" href="data:image/svg+xml,' + quote(_ICON_SVG, safe="/=':") + '">'

SITE_CSS = """
:root { color-scheme: light; --bg: #f9f9f7; --ink: #0b0b0b; --muted: #6f6d68; --line: #e1e0d9; --accent: #1f6bc4; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; --bg: #0d0d0d; --ink: #f0efec; --muted: #9d9b94; --line: #2c2c2a; --accent: #3987e5; } }
:root[data-theme="dark"] { color-scheme: dark; --bg: #0d0d0d; --ink: #f0efec; --muted: #9d9b94; --line: #2c2c2a; --accent: #3987e5; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.5 system-ui, sans-serif; }
main { max-width: 720px; margin: 0 auto; padding: 32px 16px; overflow-wrap: anywhere; }
h1 { font-size: 22px; margin: 0 0 4px; } p { color: var(--muted); margin: 0 0 20px; }
ul.maps { list-style: none; padding: 0; margin: 0; } ul.maps li { border-top: 1px solid var(--line); padding: 12px 0; }
a { color: var(--accent); font-weight: 600; text-decoration: none; } a:hover { text-decoration: underline; }
ul.maps li span { display: block; color: var(--muted); font-size: 13px; }
.intro p { color: var(--ink); margin: 0 0 12px; } .intro { margin: 0 0 24px; }
h2 { font-size: 18px; margin: 28px 0 8px; } h3 { font-size: 15px; margin: 16px 0 4px; }
.about p, .about li { color: var(--ink); } .about p { margin: 0 0 12px; } .about ul, .about ol { margin: 0 0 12px; padding-left: 22px; }
.about ul.maps { padding-left: 0; } .about .muted { color: var(--muted); }
nav.top { max-width: 720px; margin: 0 auto; padding: 16px 16px 0; }
footer.site { max-width: 720px; margin: 0 auto; padding: 0 16px 32px; color: var(--muted); font-size: 13px; }
"""

APP_NAME = "Research Map"
REPO_URL = "https://github.com/pisan-labs/research-map"


def site_maps(site_dir: Path) -> list[tuple[str, dict]]:
    """(slug, meta) for every built map under site_dir, in slug order."""
    return [(m.parent.name, json.loads(m.read_text())) for m in sorted(site_dir.glob("*/meta.json"))]


def _map_rows(maps: list[tuple[str, dict]]) -> str:
    import html as h

    return "".join(
        f"<li><a href=\"{h.escape(slug)}/index.html\">{h.escape(m['name'])}</a>"
        f"<span>{h.escape(m['university'])} · {m['people']} faculty · {m['works']:,} publications · "
        f"as of {h.escape(m['as_of'])}</span></li>"
        for slug, m in maps
    )


def _map_count(maps: list[tuple[str, dict]]) -> str:
    """"6 maps, with 88 to 297 faculty each". Not a total: one school's map can sit
    beside a map of its whole campus, so the same people can be on two maps."""
    people = [int(m["people"]) for _, m in maps]
    if not people:
        return "No maps yet"
    if len(people) == 1:
        return f"1 map, with {people[0]:,} faculty"
    span = f"{min(people):,}" if min(people) == max(people) else f"{min(people):,} to {max(people):,}"
    return f"{len(people)} maps, with {span} faculty each"


def _page(title: str, body: str) -> str:
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
{SITE_ICON}
<title>{title}</title>
<style>{SITE_CSS}</style></head><body>
{body}
</body></html>
"""


def write_site_index(site_dir: Path) -> None:
    """site/index.html (a short introduction and one row per built map, from each map's
    meta.json), site/about.html, site/sitemap.xml and site/robots.txt."""
    maps = site_maps(site_dir)
    count = _map_count(maps)
    body = f"""<main>
<h1>University research maps</h1>
<section class="intro" aria-label="Introduction">
<p>{APP_NAME} shows who works on what at a university. Each map places the full-time faculty of one school, college or campus as points, so that people with similar research sit close together, built from public directory pages and publications in OpenAlex.</p>
<p>It is for students looking for an advisor, faculty looking for collaborators, and research offices. Below: {count}. Open one, search a name or topic, click a point to see that person's research and closest colleagues, or paste a project idea to find possible advisors. Free, with no sign-in.</p>
<p><a href="about.html">About {APP_NAME}</a></p>
</section>
<ul class="maps">{_map_rows(maps)}</ul>
</main>
<footer class="site"><a href="about.html">About {APP_NAME}</a> · <a href="{REPO_URL}">Source code</a></footer>"""
    (site_dir / "index.html").write_text(_page("University research maps", body), encoding="utf-8")
    write_about_page(site_dir, maps)
    write_sitemap(site_dir)


def write_about_page(site_dir: Path, maps: list[tuple[str, dict]] | None = None) -> None:
    """site/about.html: what the maps are, who they are for, every map with its counts,
    how to use one, what is stored, limits and where the code is."""
    maps = site_maps(site_dir) if maps is None else maps
    example = next((slug for slug, _ in maps if slug == "uwb-stem"), maps[0][0] if maps else "")
    example_name = dict(maps).get(example, {}).get("name", "a map")
    body = f"""<nav class="top" aria-label="Site"><a href="index.html">← All maps</a></nav>
<main class="about">
<h1>About {APP_NAME}</h1>
<p>Interactive research maps of universities: each researcher is a point, and nearby points work on similar topics.</p>

<h2>What it is</h2>
<p>Each map covers one school, college or campus. Every point is a full-time faculty member. A person's place on the map comes from their publications since 2011 (titles and abstracts, recent work weighted more), the venues they publish in, their own description on the public directory and profile pages (research keywords, interests, bio, dissertation title) and the courses they teach. People whose research is described in similar words end up close together. Groups of nearby people form research areas, named by hand from their members' research.</p>
<p>A map is not a ranking or an evaluation of anyone.</p>

<h2>Who it is for</h2>
<ul>
<li><b>Students</b> looking for an advisor or a research project.</li>
<li><b>Faculty</b> looking for collaborators, in their own department or across the school.</li>
<li><b>Research offices</b> that want to see a school's research areas at a glance, or find people for a call for proposals.</li>
</ul>

<h2>What's inside</h2>
<p>{_map_count(maps)}:</p>
<ul class="maps">{_map_rows(maps)}</ul>
<p>Each map has:</p>
<ul>
<li><b>The map</b>: one point per person, coloured and shaped by department. Drag and zoom with the mouse, a trackpad or the buttons; a legend shows the colours.</li>
<li><b>Filters</b>: Department and Rank, and Colour by department, program or research area.</li>
<li><b>Research areas</b>: the list of named areas with how many people are in each; click one to zoom to it.</li>
<li><b>Search</b> by a name or a topic. Each result shows the records that matched: a paper title, the directory's research keywords, the profile's interests, the bio, or a listed research area.</li>
<li><b>Find advisors for a project</b>: paste a project idea or a call for proposals and get the ten people whose publications and profile text match it best, with the evidence.</li>
<li><b>Also search by meaning</b> (optional): downloads a 23 MB model once, so that search also finds related wording, not just the same words.</li>
<li><b>A card for each person</b>: their research from the directory and profile, listed research areas, distinctive terms, publication topics from OpenAlex, up to ten closest people (shown only when closer than 90% of all pairs), co-authors on the same map, recent publications, bio, and links to the directory profile, ORCID and OpenAlex.</li>
</ul>

<h2>How to use it</h2>
<ol>
<li>Pick a map from the <a href="index.html">list of maps</a>.</li>
<li>Look at the research areas in the side panel, or type a name or topic in the search box, for example <i>machine learning</i>.</li>
<li>Click a point, or a search result, to open that person's card. Read the closest people and co-authors to see who else works nearby.</li>
<li>To find people for an idea, paste it into <b>Find advisors for a project</b> and press <b>Find people</b>.</li>
</ol>
<h3>Worked example</h3>
<p>Open <a href="{example}/index.html">{example_name}</a>. Under <b>Find advisors for a project</b>, paste <i>low-cost sensors to monitor stream water quality with machine learning</i> and press <b>Find people</b>. The panel lists possible advisors, each with up to three matching records (a paper title and year, or a line from the profile), and the map zooms to them. Click a name to read their card, then follow the link to their directory profile before contacting anyone.</p>

<h2>Sign-in, privacy and what is stored</h2>
<ul>
<li>There is no sign-in and no account. Search and project matching run in your browser; what you type is not sent anywhere.</li>
<li>Your browser remembers two settings on this device: light or dark theme, and whether search by meaning is on.</li>
<li>Search by meaning, only when you turn it on, downloads its code from cdn.jsdelivr.net and the model from Hugging Face.</li>
<li>The data on the maps is public: university directory and profile pages, and publications from <a href="https://openalex.org">OpenAlex</a>. E-mail addresses and phone numbers are removed before a map is published.</li>
<li>Each map has an opt-out list. Corrections go to the university's directory page; the map is rebuilt from it.</li>
</ul>

<h2>Limits</h2>
<ul>
<li>Full-time faculty only (professor and lecturer titles); emeriti, adjunct and visiting faculty are left out.</li>
<li>Each map is a snapshot, dated on the list above; it changes only when it is rebuilt.</li>
<li>Publications are matched to people by name and institution. A person can be missed, or share a name with someone else; a few matches were checked and fixed by hand.</li>
<li>People with few publications and little profile text are drawn as hollow points: their position is less certain. People with no research text and no matched publications are not on the map, but search still finds them.</li>
<li>The larger maps are several megabytes and can be slow to open on a phone.</li>
</ul>

<h2>Where it came from</h2>
<p>Inspired by the <a href="https://tanitim.gtu.edu.tr/arastirma-haritasi/?lang=en">GTU Research Map</a>, and built as a reusable tool for many universities. Placement uses a local open text model and UMAP; research areas are communities of nearest neighbours. Each map's side panel, under "How this map is made", gives the details and the directory pages it was built from.</p>
<p>Source code (MIT licence): <a href="{REPO_URL}">pisan-labs/research-map on GitHub</a>.</p>
</main>
<footer class="site"><a href="index.html">All maps</a> · <a href="{REPO_URL}">Source code</a></footer>"""
    (site_dir / "about.html").write_text(_page(f"About {APP_NAME}: university research maps", body), encoding="utf-8")


SITE_URL = "https://research-map.hintwise.org"


def write_sitemap(site_dir: Path, site_url: str = SITE_URL) -> None:
    """site/sitemap.xml (the index page and one URL per built map, dated by the map's as_of)
    and site/robots.txt (allow all, name the sitemap). Netlify has no build step, so these
    are written beside index.html and committed with it."""
    from xml.sax.saxutils import escape

    base = site_url.rstrip("/")
    entries = [(f"{base}/", None), (f"{base}/about.html", None)]
    dates = []
    for meta_path in sorted(site_dir.glob("*/meta.json")):
        as_of = str(json.loads(meta_path.read_text()).get("as_of", ""))
        day = as_of if re.fullmatch(r"\d{4}-\d{2}-\d{2}", as_of) else None
        if day:
            dates.append(day)
        entries.append((f"{base}/{meta_path.parent.name}/", day))
    if dates:
        entries[0] = (entries[0][0], max(dates))
        entries[1] = (entries[1][0], max(dates))
    urls = "".join(
        f"  <url><loc>{escape(loc)}</loc>" + (f"<lastmod>{day}</lastmod>" if day else "") + "</url>\n"
        for loc, day in entries
    )
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls + "</urlset>\n"
    )
    (site_dir / "sitemap.xml").write_text(xml, encoding="utf-8")
    (site_dir / "robots.txt").write_text(
        f"User-agent: *\nAllow: /\n\nSitemap: {base}/sitemap.xml\n", encoding="utf-8"
    )
