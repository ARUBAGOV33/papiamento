"""The public pages must not promise files that are not there, or a permission we
do not have in writing. Run from the repo root:
python3 -m unittest discover -s tests -v
"""

import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PAGES = ["README.md", "CONTRIBUTING.md", "GOVERNANCE.md", "SECURITY.md", "RELEASING.md", "CODE_OF_CONDUCT.md", "release/dataset-card.md"]
# A file or folder of this repository between backticks or as a link target.
FOLDERS = "_meta|_templates|lexicon|grammar|rules|corpus|eval|sources|release|tools|tests|\\.github"
PATH = re.compile(r"[`(]((?:%s)/[^`()#<>\s*…]*)[`)#]" % FOLDERS)


def text(name):
    return (REPO / name).read_text(encoding="utf-8")


class PublicPagesTest(unittest.TestCase):
    def test_named_files_exist(self):
        missing = []
        for page in PAGES:
            base = (REPO / page).parent if page.startswith("release/") else REPO
            for path in PATH.findall(text(page)):
                if not (REPO / path).exists() and not (base / path).exists():
                    missing.append("%s names %s" % (page, path))
        self.assertEqual(missing, [])

    def test_pending_permission_is_said_everywhere(self):
        if "Written confirmation pending" not in text("sources/permissions/README.md"):
            self.skipTest("the written permission is filed: remove 'pending' from the public pages and this test")
        for page in ("README.md", "release/dataset-card.md"):
            self.assertIn("written confirmation is", text(page), page)
            self.assertIn("pending", text(page), page)


if __name__ == "__main__":
    unittest.main()
