import importlib.util
import json
import tempfile
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).parents[1] / "server" / "GlpiIncrementalCollector.py"
SPEC = importlib.util.spec_from_file_location("collector", MODULE_PATH)
collector = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(collector)


class FakeClient:
    def changed_ticket_ids(self, since):
        self.since = since
        return [42]

    def get_item(self, itemtype, item_id, fields):
        if itemtype == "Ticket":
            return {"id": 42, "name": "Chamado atualizado", "date": "2026-11-19 09:00:00", "date_mod": "2026-11-19 09:05:00", "status": 2, "is_deleted": 0}
        if itemtype == "User":
            return {"id": item_id, "name": "tecnico", "firstname": "Técnico", "realname": "Teste", "is_active": 1, "is_deleted": 0}
        return None

    def get_ticket_relations(self, ticket_id, itemtype):
        if itemtype == "Ticket_User":
            return [{"id": 500, "tickets_id": ticket_id, "users_id": 7, "type": 2}]
        return []

    def get_user_groups(self, user_id):
        return [{"id": 600, "users_id": user_id, "groups_id": 2}]


class SearchClient(collector.GlpiClient):
    def __init__(self):
        super().__init__("http://glpi.local/apirest.php", "app", "user", page_size=200)

    def request_json(self, endpoint, params=None, **kwargs):
        if endpoint == "listSearchOptions/Ticket":
            return {
                "common": {"name": "Características"},
                "2": {"table": "glpi_tickets", "field": "id", "uid": "Ticket.id"},
                "19": {"table": "glpi_tickets", "field": "date_mod", "uid": "Ticket.date_mod"},
                "67": {"table": "glpi_tickets", "field": "id"},
            }
        if endpoint == "search/Ticket/":
            self.last_search_params = params
            rows = [{"2": 41, "19": "2026-11-19 09:00:00"}, {"2": "42", "19": "2026-11-19 09:01:00"}]
            matching = [row for row in rows if row["19"] > params["criteria[0][value]"]]
            if params.get("withindexes") == "true":
                return {"totalcount": len(matching), "data": {str(row["2"]): {"19": row["19"], "67": None} for row in matching}}
            return {"totalcount": len(matching), "data": [{"19": row["19"], "67": None} for row in matching]}
        raise AssertionError(endpoint)


class IncrementalStoreTests(unittest.TestCase):
    def test_search_options_are_discovered_instead_of_hard_coded(self):
        client = SearchClient()
        ids = client.changed_ticket_ids(collector.dt.datetime.fromisoformat("2026-11-19T11:58:00Z"))
        self.assertEqual(ids, [41, 42])
        self.assertEqual(client.last_search_params["criteria[0][field]"], 19)
        self.assertEqual(client.last_search_params["criteria[0][value]"], "2026-11-19 08:58:00")
        self.assertEqual(client.last_search_params["withindexes"], "true")

    def test_incremental_replaces_ticket_scoped_relations(self):
        with tempfile.TemporaryDirectory() as directory:
            store = collector.Store(Path(directory) / "cache.sqlite")
            try:
                with store.connection:
                    store.set_meta(collector.INCREMENTAL_CURSOR, "2026-11-19T11:56:00Z")
                    store.set_meta("last_success_at", "2026-11-19T12:00:00Z")
                    store.upsert_many("Ticket", [{"id": 42, "name": "Antigo"}])
                    store.upsert_many("Ticket_User", [{"id": 499, "tickets_id": 42, "users_id": 9, "type": 2}])
                client = FakeClient()
                changed = collector.incremental_sync(client, store, 2)
                self.assertEqual(collector.iso_z(client.since), "2026-11-19T11:54:00Z")
                self.assertEqual(changed, 1)
                self.assertEqual(store.items("Ticket")[0]["name"], "Chamado atualizado")
                links = store.items("Ticket_User")
                self.assertEqual(len(links), 1)
                self.assertEqual(links[0]["users_id"], 7)
                self.assertEqual(store.items("User")[0]["id"], 7)
                self.assertEqual(store.items("Group_User")[0]["groups_id"], 2)
            finally:
                store.close()

    def test_legacy_cache_reconciles_before_using_new_cursor(self):
        with tempfile.TemporaryDirectory() as directory:
            store = collector.Store(Path(directory) / "cache.sqlite")
            try:
                now = collector.iso_z()
                with store.connection:
                    store.set_meta("last_success_at", now)
                    store.set_meta("last_full_at", now)
                self.assertEqual(collector.determine_mode(store, "auto", 24), "full")
                with store.connection:
                    store.set_meta(collector.INCREMENTAL_CURSOR, now)
                self.assertEqual(collector.determine_mode(store, "auto", 24), "incremental")
            finally:
                store.close()

    def test_export_preserves_analyzer_contract(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            store = collector.Store(root / "cache.sqlite")
            try:
                with store.connection:
                    store.set_meta("last_success_at", "2026-11-19T12:00:00Z")
                    store.upsert_many("Ticket", [{"id": 1, "name": "Teste", "is_deleted": 0}])
                    store.mark_endpoint("Ticket", True)
                output = root / "dataset.json"
                collector.export_dataset(store, output, "http://glpi.local/apirest.php")
                payload = json.loads(output.read_text(encoding="utf-8"))
                self.assertEqual(payload["collections"]["Ticket"]["count"], 1)
                self.assertEqual(payload["collections"]["Ticket"]["items"][0]["id"], 1)
                self.assertIn("scope", payload)
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()

