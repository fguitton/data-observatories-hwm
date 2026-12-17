# Configuration in MongoDB

The configuration is everything an administrator describes about the facility: sites (with their bridges), rooms (with panels and schedules), walls (grid, screen size, page template, policy, default positions), nodes, browser policies, image rings, and node and panel models. It follows the schemas of [04-desired-state.md](spec/04-desired-state.md) and is kept in MongoDB, like every other piece of OVE-HWM data.

## How it is kept

- **One document, one version.** The whole configuration is one document (`configuration`, id `current`) with a version that rises with every change. A change reads the current version and stores the next one in a single write, so the controller never sees half a change.
- **Validated whole.** Every change is checked against the object schemas and the references between objects before it is stored:
  - ids are unique;
  - rooms, walls, nodes, panels and policies exist where they are referenced;
  - positions are inside the grid, and one output drives one position;
  - panel models speak the panel's protocol;
  - node models have enough outputs;
  - image rings exist;
  - key fingerprints are not shared.

  A change that fails is refused with every problem listed (object, field, message), and the configuration in use stays.
- **History.** Every version is kept in `configuration_history` (the last 500), with who changed what. Any kept version can be restored, which stores it as a new version.
- **Audited.** Imports, edits, deletions and restores are audit records (`configuration.import`, `.put`, `.delete`, `.restore`), including refused and denied attempts.
- **Applied at once.** A stored change rebuilds the topology. When the result differs, the topology generation rises, and nodes and bridges receive new signed specs.

Some things are kept next to the configuration and override it:
- machines enrolled in the console (`machines`, [enrolment.md](enrolment.md)): their key, serial and MAC;
- screen positions saved by wall setup (`wall_mappings`, [wall-setup.md](wall-setup.md)).

A node in the configuration needs no key fingerprint. Without one, the machine waits under Machines until an administrator enrols it.

## Who can change it

Reading and changing the configuration need the Administrator role over all sites.

## In the console

**Configuration** lists every object by kind. Each object can be edited as JSON, added, or deleted. The page also:
- exports the whole configuration as JSON;
- imports a whole configuration from a JSON or YAML file;
- lists the history, with a button to restore any version.

A refused change shows each problem.

## API

| Route | What |
|---|---|
| `GET /configuration` | The configuration, its version, and who changed it last. |
| `PUT /configuration` | Replace it whole (`{configuration, version}`): an import. |
| `PUT /configuration/{kind}/{id}` | Add or replace one site, room, wall, node or policy (`{object, version}`). |
| `PUT /configuration/images`, `PUT /configuration/models` | Replace the image rings or the models. |
| `DELETE /configuration/{kind}/{id}?version=` | Delete one object. |
| `GET /configuration/history` | The versions kept, newest first. |
| `POST /configuration/history/{version}/restore` | Make an earlier version current again (`{version}`: the current one). |

`version` is the version the change was made from. If someone changed the configuration since, the change is refused (409) and must be made again from what is there now.

## First start

A new installation has no configuration: the controller runs with an empty topology until one is imported. Import one in the console, or set `HWM_CONFIG_SEED` to a YAML or JSON file, or to a folder laid out as `sites/`, `rooms/`, `walls/`, `nodes/`, `policies/`, `images.yaml` and `models.yaml`. The seed is imported only while MongoDB holds no configuration, and is ignored after that. The simulated site seeds its own configuration the same way.

`tooling/import-legacy` turns a next-ove bridge configuration into such a folder of draft objects to review and complete. Importing the observatory's hardware manifest is still to be designed.
