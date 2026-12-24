import pytest

from research_map.bundle import privacy_problems, scrub
from research_map.cli import coauthor_pairs
from research_map.text import Doc, recency_weight


def test_scrub_removes_contacts():
    text = "Write to jane.doe@example.edu or call (425) 352-5000 about tilings."
    out = scrub(text)
    assert "@" not in out and "352" not in out and "tilings" in out


def test_privacy_scan_flags_ids_but_not_years_or_dois():
    assert privacy_problems('{"t":"Paper 2019","u":"https://doi.org/10.1145/3287324.3287440"}') == []
    assert privacy_problems('{"x":"123-45-6789"}') == ["123-45-6789"]
    assert privacy_problems('{"x":"a@b.org"}') == ["a@b.org"]


def test_write_html_refuses_contact_details(tmp_path):
    from research_map.bundle import write_html

    web = tmp_path / "web"
    (web / "vendor").mkdir(parents=True)
    for name in ("template.html", "map.css", "map.js", "search.js", "vendor/d3.v7.9.0.min.js"):
        (web / name).write_text("/*__DATA__*/" if name == "template.html" else "")
    with pytest.raises(ValueError):
        write_html({"meta": {"name": "x"}, "bio": "mail me@x.org"}, web, tmp_path / "out.html")


def test_coauthor_pairs_count_shared_papers_once():
    works = {
        "ann": [{"id": "W1", "authors": ["A1", "A2"]}, {"id": "W2", "authors": ["A1", "A2", "A9"]}],
        "bob": [{"id": "W1", "authors": ["A1", "A2"]}],
    }
    pairs = coauthor_pairs(works, {"ann": ["A1"], "bob": ["A2"]})
    assert pairs == {"ann": {"bob": 2}, "bob": {"ann": 2}}


def test_components_and_recency():
    assert recency_weight(2024, 2026) == 1.0 and recency_weight(2012, 2026) == 0.6 and recency_weight(1990, 2026) == 0.35
    d = Doc("x", {"keywords": "tilings"}, works=[{"title": "T", "abstract": "A", "year": 2025, "venue": "V"}],
            courses="Discrete math")
    c = d.components(2026)
    assert set(c) == {"self", "works", "venues", "courses"}
    assert c["works"] == [("T. A", 1.0)] and c["venues"] == [("V", 1.0)]
    assert Doc("y", {}).components(2026) == {}


def test_privacy_scan_ignores_links_and_page_ranges():
    blob = '{"u":"https://doi.org/10.1007/978-981-97-4581-2_3","t":"Proc. 383-390.4492 x"}'
    assert privacy_problems(blob) == []
    assert privacy_problems('{"b":"call 425.352.5000"}') == ["425.352.5000"]
    assert privacy_problems('{"b":"call (425) 352-5000"}') == ["(425) 352-5000"]


def test_label_overrides_follow_members(tmp_path):
    from research_map.cli import apply_label_overrides

    f = tmp_path / "labels.yaml"
    f.write_text("- {level: area, member: bob, label: Robotics}\n- {level: area, member: cy, label: Dup}\n- {level: area, member: zed, label: Gone}\n")
    clusters, names = [0, 1, 1], {0: ["a"], 1: ["b"]}
    apply_label_overrides(f, ["ann", "bob", "cy"], {"area": (clusters, names)})
    assert names == {0: ["a"], 1: ["Robotics"]}


def test_write_sitemap_lists_index_and_maps(tmp_path):
    import json
    import xml.etree.ElementTree as ET

    from research_map.bundle import write_sitemap

    for slug, as_of in [("uwb", "2026-11-14"), ("uwt", "2026-11-13"), ("odd", "soon")]:
        (tmp_path / slug).mkdir()
        (tmp_path / slug / "meta.json").write_text(json.dumps({"as_of": as_of}))
    write_sitemap(tmp_path, "https://maps.example.org/")
    ns = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    root = ET.parse(tmp_path / "sitemap.xml").getroot()
    got = {u.find("s:loc", ns).text: getattr(u.find("s:lastmod", ns), "text", None) for u in root}
    assert got == {
        "https://maps.example.org/": "2026-11-14",
        "https://maps.example.org/about.html": "2026-11-14",
        "https://maps.example.org/odd/": None,
        "https://maps.example.org/uwb/": "2026-11-14",
        "https://maps.example.org/uwt/": "2026-11-13",
    }
    robots = (tmp_path / "robots.txt").read_text()
    assert "Allow: /" in robots and "Sitemap: https://maps.example.org/sitemap.xml" in robots


def _two_maps(tmp_path):
    import json

    for slug, name, people, works in [("uwb-stem", "UW Bothell School of STEM", 88, 2136), ("uwt", "UW Tacoma", 256, 6177)]:
        (tmp_path / slug).mkdir()
        (tmp_path / slug / "meta.json").write_text(json.dumps(
            {"name": name, "university": "University of Washington", "as_of": "2026-11-14", "people": people, "works": works}))


def test_site_index_has_introduction_and_about_link(tmp_path):
    import re

    from research_map.bundle import write_site_index

    _two_maps(tmp_path)
    write_site_index(tmp_path)
    page = (tmp_path / "index.html").read_text()
    intro = page[page.index('<section class="intro"'):page.index("</section>")]
    assert "shows who works on what at a university" in intro
    assert "students looking for an advisor, faculty looking for collaborators" in intro
    assert "2 maps, with 88 to 256 faculty each" in intro
    assert "paste a project idea" in intro and "no sign-in" in intro
    assert '<a href="about.html">About Research Map</a>' in intro
    assert page.index("</section>") < page.index('<ul class="maps">')  # introduction before the list
    assert len(re.findall(r"<h1[ >]", page)) == 1
    assert '<a href="uwb-stem/index.html">UW Bothell School of STEM</a>' in page
    assert "<footer" in page and page.count('href="about.html"') == 2


def test_about_page_lists_every_map_and_its_sections(tmp_path):
    import re

    from research_map.bundle import write_site_index

    _two_maps(tmp_path)
    write_site_index(tmp_path)
    about = (tmp_path / "about.html").read_text()
    assert "<title>About Research Map: university research maps</title>" in about
    assert re.findall(r"<h1[ >][^<]*", about) == ["<h1>About Research Map"]
    heads = re.findall(r"<h2>([^<]+)</h2>", about)
    assert heads == ["What it is", "Who it is for", "What's inside", "How to use it",
                     "Sign-in, privacy and what is stored", "Limits", "Where it came from"]
    assert "<p>2 maps, with 88 to 256 faculty each:</p>" in about
    assert "88 faculty · 2,136 publications" in about and "256 faculty · 6,177 publications" in about
    assert 'Open <a href="uwb-stem/index.html">UW Bothell School of STEM</a>' in about  # worked example
    assert '<a href="index.html">' in about and "https://github.com/pisan-labs/research-map" in about
    assert "<main" in about and "<nav" in about and "<footer" in about


def test_about_page_example_falls_back_to_first_map(tmp_path):
    import json

    from research_map.bundle import write_about_page

    (tmp_path / "abc").mkdir()
    (tmp_path / "abc" / "meta.json").write_text(json.dumps(
        {"name": "ABC", "university": "U", "as_of": "2026-01-01", "people": 1, "works": 0}))
    write_about_page(tmp_path)
    about = (tmp_path / "about.html").read_text()
    assert "1 map, with 1 faculty:" in about and 'Open <a href="abc/index.html">ABC</a>' in about


def test_map_footer_links_to_all_maps_and_about():
    from pathlib import Path

    js = (Path(__file__).resolve().parents[2] / "web" / "map.js").read_text()
    foot = next(line for line in js.splitlines() if '$("foot").innerHTML' in line)
    assert '<a href="../index.html">All maps</a>' in foot and '<a href="../about.html">About Research Map</a>' in foot


def test_map_count_wording():
    from research_map.bundle import _map_count

    meta = lambda n: ("x", {"people": n})
    assert _map_count([]) == "No maps yet"
    assert _map_count([meta(5), meta(5)]) == "2 maps, with 5 faculty each"
    assert _map_count([meta(1200), meta(30)]) == "2 maps, with 30 to 1,200 faculty each"


def _contrast(a: str, b: str) -> float:
    def lum(h: str) -> float:
        c = [int(h[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        c = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    hi, lo = sorted((lum(a), lum(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def test_site_colours_meet_aa_contrast_in_both_themes():
    import re

    from research_map.bundle import SITE_CSS

    themes = [dict(re.findall(r"--(\w+): (#[0-9a-f]{6})", block)) for block in SITE_CSS.strip().splitlines()[:3]]
    assert len(themes) == 3 and all({"bg", "ink", "muted", "accent"} <= set(t) for t in themes)
    for t in themes:  # links, body text and muted text on the page background
        for fg in ("accent", "ink", "muted"):
            assert _contrast(t[fg], t["bg"]) >= 4.5, (fg, t[fg], t["bg"])


def test_wording_matches_what_the_maps_hold(tmp_path):
    from research_map.bundle import write_site_index

    _two_maps(tmp_path)
    write_site_index(tmp_path)
    index, about = (tmp_path / "index.html").read_text(), (tmp_path / "about.html").read_text()
    assert "one school, college or campus" in index and "one school's" not in index
    assert "Each map covers one school, college or campus." in about
    assert "up to ten closest people (shown only when closer than 90% of all pairs)" in about
    assert "the ten closest people" not in about


def test_built_pages_embed_the_current_map_js():
    """Front-end changes ship by patching site/*/index.html: a rebuild needs the data cache."""
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    js = (root / "web" / "map.js").read_text(encoding="utf-8")
    pages = sorted((root / "site").glob("*/index.html"))
    assert pages, "no built maps under site/"
    stale = [p.name for p in pages if js not in p.read_text(encoding="utf-8")]
    assert not stale, f"these built maps hold an older web/map.js: {stale}"


def test_every_page_declares_an_inline_icon():
    """Without a <link rel=icon> the browser asks the server for /favicon.ico and 404s.
    The icon is a data URI so a map page opened from file:// stays self-contained."""
    from pathlib import Path

    from research_map.bundle import SITE_ICON, _page

    assert SITE_ICON.startswith('<link rel="icon" href="data:image/svg+xml,')
    assert "#" not in SITE_ICON and " " not in SITE_ICON.split('href="', 1)[1]  # URL-encoded
    assert 'rel="icon"' in _page("T", "<main></main>")
    # The map template carries the placeholder, so a rebuild keeps the icon too.
    template = (Path(__file__).resolve().parents[2] / "web" / "template.html").read_text(encoding="utf-8")
    assert "__ICON__" in template


def test_built_pages_all_declare_the_icon():
    from pathlib import Path

    from research_map.bundle import SITE_ICON

    site = Path(__file__).resolve().parents[2] / "site"
    pages = sorted(site.glob("*/index.html")) + [site / "index.html", site / "about.html"]
    missing = [p.name if p.parent == site else p.parent.name
               for p in pages if SITE_ICON not in p.read_text(encoding="utf-8")]
    assert not missing, f"no icon on: {missing}"
