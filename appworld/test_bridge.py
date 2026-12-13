import unittest

from appworld.bridge import (
    github_slug_from_repo,
    mcp_alias,
    parse_lfs_pointer,
    translate_tracker_dict,
)


class AppWorldBridgeUnitTests(unittest.TestCase):
    def test_mcp_alias_normalizes_underscored_app_names(self) -> None:
        self.assertEqual(mcp_alias("simple_note"), "simplenote")
        self.assertEqual(mcp_alias("file_system"), "filesystem")
        self.assertEqual(mcp_alias("spotify"), "spotify")
        self.assertEqual(mcp_alias("supervisor"), "supervisor")
        with self.assertRaises(ValueError):
            mcp_alias("123_invalid")

    def test_parse_lfs_pointer_handles_valid_and_binary_inputs(self) -> None:
        oid = "88d21fc526c1655bb3eee4adfca78ccac793921e4506f28f734ecdb19af77a62"
        pointer = (
            "version https://git-lfs.github.com/spec/v1\n"
            f"oid sha256:{oid}\n"
            "size 193950\n"
        )
        self.assertEqual(parse_lfs_pointer(pointer), (oid, 193950))
        self.assertIsNone(parse_lfs_pointer("not an lfs pointer"))
        with self.assertRaises(ValueError):
            parse_lfs_pointer("version https://git-lfs.github.com/spec/v1\noid sha256:bad\nsize 10\n")

    def test_github_slug_extraction(self) -> None:
        self.assertEqual(
            github_slug_from_repo("https://github.com/StonyBrookNLP/appworld.git"),
            "StonyBrookNLP/appworld",
        )
        self.assertEqual(
            github_slug_from_repo("git@github.com:StonyBrookNLP/appworld.git"),
            "StonyBrookNLP/appworld",
        )

    def test_translate_tracker_maps_no_op_labels_to_f2p_and_p2p(self) -> None:
        failed_with_collateral = translate_tracker_dict(
            {
                "success": False,
                "difficulty": 2,
                "num_tests": 3,
                "passes": [{"requirement": "goal 1", "label": "no_op_fail"}],
                "failures": [
                    {"requirement": "goal 2", "label": "no_op_fail", "trace": "..."},
                    {"requirement": "no collateral damage", "label": "no_op_pass", "trace": "..."},
                ],
            }
        )
        self.assertEqual(failed_with_collateral["reward"], 0)
        self.assertAlmostEqual(failed_with_collateral["partial"], 1 / 3)
        self.assertEqual(failed_with_collateral["f2p_total"], 2)
        self.assertEqual(failed_with_collateral["f2p_passed"], 1)
        self.assertEqual(failed_with_collateral["p2p_total"], 1)
        self.assertEqual(failed_with_collateral["p2p_passed"], 0)

        clean_pass = translate_tracker_dict(
            {
                "success": True,
                "difficulty": 1,
                "num_tests": 2,
                "passes": [
                    {"requirement": "goal", "label": "no_op_fail"},
                    {"requirement": "invariant", "label": "no_op_pass"},
                ],
                "failures": [],
            }
        )
        self.assertEqual(
            clean_pass,
            {
                "reward": 1,
                "partial": 1.0,
                "f2p_total": 1,
                "f2p_passed": 1,
                "p2p_total": 1,
                "p2p_passed": 1,
            },
        )


if __name__ == "__main__":
    unittest.main()
