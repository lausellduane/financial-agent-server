# Tasks

## 1. Deploying one named commit

- [x] 1.1 Give `finance-deploy` an optional commit argument: fast-forward to exactly that commit, refuse a commit that is not ahead of the one running
- [x] 1.2 Make `finance-deploy` able to go back: on a failed start, return to the previous commit, reinstall, restart and check again, and exit with a code that says which of the three outcomes happened
- [x] 1.3 Keep `finance-deploy` with no argument behaving as it does today, apart from going back by itself

## 2. The check and the decision

- [x] 2.1 Write `finance-autodeploy` in the setup script: read the head of `master`, stop when the server already runs it or when automatic deploy is off
- [x] 2.2 Ask GitHub's public API for the commit's `Test` check run; treat only a completed, successful run by GitHub Actions as passed
- [x] 2.3 Keep the state files: on or off, last outcome and time, and the commit not to retry; clear that commit when the head moves on
- [x] 2.4 Add `finance-autodeploy on`, `off` and `status`
- [x] 2.5 Turn automatic deploy off when going back fails too

## 3. Telling the owner

- [x] 3.1 Publish each outcome to the local ntfy with the wording in the design; log only when ntfy is not set up
- [x] 3.2 Report a held commit once, and "ahead for over an hour" once per commit
- [x] 3.3 Add "The setup script changed: run it again." when the deployed commits touch `deploy/setup-vultr.sh`

## 4. Installing it

- [x] 4.1 Add the opt-in step to `deploy/setup-vultr.sh` (`FINANCE_AUTODEPLOY=1`), with the service and a five-minute timer; later runs keep the choice
- [x] 4.2 Install it in the off state and print how to turn it on

## 5. Tests and documents

- [x] 5.1 Add a root test file that runs the script against stand-ins for `git`, `curl`, `sudo`, `systemctl`, `npm` and `finance-backup`, one test per scenario in the spec, and add it to the `test` script
- [x] 5.2 Run `shellcheck` on the generated scripts
- [x] 5.3 Rewrite the deploy section of `deploy/README.md`: how it works, the three commands, what each notification means, how to go back by hand
- [x] 5.4 Change the merging and deploying rules in `CLAUDE.md`: merge only when Duane names the pull request; the deploy follows the merge

## 6. Turning it on

- [ ] 6.1 Confirm with Duane that two-factor sign-in is on for the GitHub account
- [ ] 6.2 Deploy the build by hand and re-run the setup script with `FINANCE_AUTODEPLOY=1`, on Duane's word
- [ ] 6.3 Prove going back on a private copy of the checkout, not the live service
- [ ] 6.4 Turn it on and prove it with a harmless pull request: the notification arrives and the server changes commit
