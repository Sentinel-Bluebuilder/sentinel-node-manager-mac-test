# Sentinel Node Manager: Mac test

Runs the command line of [Sentinel Node Manager for Solana](https://github.com/Sentinel-Bluebuilder/sentinel-solana-node-manager)
on a GitHub Mac runner with Docker Desktop, against Solana **devnet**. Devnet tokens have no value.

- `app/`: the Node Manager source under test, a development version. For normal use, get a
  [release](https://github.com/Sentinel-Bluebuilder/sentinel-solana-node-manager/releases).
- `mac/`: the test scripts.
- `.github/workflows/mac-test.yml`: the job. It deploys a node, runs paid test sessions, tries the session, node and
  Docker commands, then removes the node. It is started by hand.

The job page shows which checks passed. Full logs are encrypted, because they can contain details of the test setup.
