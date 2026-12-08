# Changelog

## [0.4.13](https://github.com/Vibiz-ai/principia/compare/v0.4.12...v0.4.13) (2026-12-06)


### Features

* agents and terminals survive app restarts, crashes and updates (session daemon) ([#198](https://github.com/Vibiz-ai/principia/issues/198)) ([49ddf11](https://github.com/Vibiz-ai/principia/commit/49ddf113de756fd633f369b344abc3d3bc0a5638))
* Connect thelastapi in one click; sidebar shows a business's chats ([#190](https://github.com/Vibiz-ai/principia/issues/190)) ([176cba8](https://github.com/Vibiz-ai/principia/commit/176cba886988fe053a52a9fadc48b7f65a4457b5))
* Principia CLI-first — one command layer for CLI, MCP, UI, phone and cloud ([#192](https://github.com/Vibiz-ai/principia/issues/192)) ([500641e](https://github.com/Vibiz-ai/principia/commit/500641ec1abca0b8b00affbc0f1f5dd93f880fb7))


### Bug Fixes

* **artifacts:** watch the artifacts folder with one native recursive watch ([#187](https://github.com/Vibiz-ai/principia/issues/187)) ([e0ed2fd](https://github.com/Vibiz-ai/principia/commit/e0ed2fdd7d223622fa50b12be31b84219014a9fb))

## [0.4.12](https://github.com/Vibiz-ai/principia/compare/v0.4.11...v0.4.12) (2026-11-27)


### Bug Fixes

* **cloud:** copy phone-site into the image build so the phone app builds ([#182](https://github.com/Vibiz-ai/principia/issues/182)) ([4673402](https://github.com/Vibiz-ai/principia/commit/46734026a1bd1419dd0cfe4cece8fff3cf5b775a))

## [0.4.11](https://github.com/Vibiz-ai/principia/compare/v0.4.10...v0.4.11) (2026-11-27)


### Features

* **cloud:** one-line install on your own server + fixes from a real SSH install ([#179](https://github.com/Vibiz-ai/principia/issues/179)) ([0ec67df](https://github.com/Vibiz-ai/principia/commit/0ec67df8766bf69db4967c2d86d65c3d434e0f33))
* **cloud:** use your cloud from your phone, with no Mac in between ([#177](https://github.com/Vibiz-ai/principia/issues/177)) ([9c31901](https://github.com/Vibiz-ai/principia/commit/9c3190182a0113933bea444069af9e819ed23faa))


### Bug Fixes

* no endless loading while the cloud sleeps; Passport watchers recover ([#171](https://github.com/Vibiz-ai/principia/issues/171)) ([f9d1ddc](https://github.com/Vibiz-ai/principia/commit/f9d1ddce64002d9e23d714e507d97d963ceed900))

## [0.4.10](https://github.com/Vibiz-ai/principia/compare/v0.4.9...v0.4.10) (2026-11-16)


### Features

* cloud chats — run a chat on your cloud machine, marked Cloud on Mac and iPhone ([#170](https://github.com/Vibiz-ai/principia/issues/170)) ([9a0bdc2](https://github.com/Vibiz-ai/principia/commit/9a0bdc24bce6cc0d9155b83df927babb55752ae5))


### Bug Fixes

* **cloud:** publish the cloud image without Passport; Passport is optional ([#166](https://github.com/Vibiz-ai/principia/issues/166)) ([98fea5e](https://github.com/Vibiz-ai/principia/commit/98fea5ebcb400d5d2f312331fb4f69d8c21c6420))

## [0.4.9](https://github.com/Vibiz-ai/principia/compare/v0.4.8...v0.4.9) (2026-11-15)


### Features

* simpler Principia, and Turn On Cloud ([#163](https://github.com/Vibiz-ai/principia/issues/163)) ([0d62da4](https://github.com/Vibiz-ai/principia/commit/0d62da47ac800f4e7639c77cc51d62e3fc47f5d6))

## [0.4.8](https://github.com/Vibiz-ai/principia/compare/v0.4.7...v0.4.8) (2026-11-05)


### Features

* **chats:** newest first, a dot that clears, quiet chats fold under Older (PR-86) ([405406f](https://github.com/Vibiz-ai/principia/commit/405406f9d72da7b41a4560216a8c297c704f3ae3))
* **chats:** newest first, a dot that clears, quiet chats fold under Older (PR-86) ([b70c651](https://github.com/Vibiz-ai/principia/commit/b70c65141ebd2b32a9000ad31353917f9283008d))

## [0.4.7](https://github.com/Vibiz-ai/principia/compare/v0.4.6...v0.4.7) (2026-11-05)


### Features

* **chats:** one clear state per row, and no endless loaders (PR-101) ([b1829a1](https://github.com/Vibiz-ai/principia/commit/b1829a175d319b538a99532a159c22693054cdd5))
* **chats:** one clear state per row, no endless loaders (PR-101) ([77f2b4f](https://github.com/Vibiz-ai/principia/commit/77f2b4f6eefe32eeca166220643dba5921580dac))


### Bug Fixes

* **tasks:** a chat-tracked task shows its chat, never "Starting…" (PR-100) ([b83417f](https://github.com/Vibiz-ai/principia/commit/b83417f48add798ef6246cbdb5304cfb70e34a9d))

## [0.4.6](https://github.com/Vibiz-ai/principia/compare/v0.4.5...v0.4.6) (2026-11-03)


### Bug Fixes

* **release:** retry the ticket checks when Apple cannot be reached ([90a6e8a](https://github.com/Vibiz-ai/principia/commit/90a6e8aaee204e0e1a4aa9205246679d956602fb))
* **release:** retry the ticket checks when Apple cannot be reached ([1534739](https://github.com/Vibiz-ai/principia/commit/1534739d965ee0d4c2bd5d9628c228497fedd7bd))

## [0.4.5](https://github.com/Vibiz-ai/principia/compare/v0.4.4...v0.4.5) (2026-11-02)


### Bug Fixes

* **release:** retry stapling when the connection to Apple drops ([1e41138](https://github.com/Vibiz-ai/principia/commit/1e41138df8df1d380aadac94a67049f0c37e88ce))
* **release:** retry stapling when the connection to Apple drops ([f35c6d1](https://github.com/Vibiz-ai/principia/commit/f35c6d182339efa9af90054aa440182e77e99778))

## [0.4.4](https://github.com/Vibiz-ai/principia/compare/v0.4.3...v0.4.4) (2026-11-02)


### Features

* chats only, main chat across companies, decision badges ([60702da](https://github.com/Vibiz-ai/principia/commit/60702da5eeb7fce4465e54e2ec78452987e6262f))
* **chats:** only chats, New task is Claude, agents on request ([b18cebb](https://github.com/Vibiz-ai/principia/commit/b18cebbe6b79bf29ce3d336453ce2ba6dc470457))
* **hq:** a main chat above the companies ([b2c8e7d](https://github.com/Vibiz-ai/principia/commit/b2c8e7d7586d8b009dbfedae70f1dd88e8baf7cb))
* **hq:** create a company by talking, and start chats with no sheet ([646b49f](https://github.com/Vibiz-ai/principia/commit/646b49fd51a5e3c886335f62b79cd2f0cb6db93f))
* **needs:** a badge counts decisions, not finished work ([c556a37](https://github.com/Vibiz-ai/principia/commit/c556a3774e8a37c6641d0c07efd23549a9aaa24e))
* **onboarding:** create a company from a chat with one click ([e01af11](https://github.com/Vibiz-ai/principia/commit/e01af115f74fafea5c6af7be6a7761443041882b))


### Bug Fixes

* **browser:** keep a conversation's tabs across its replies and let the founder reach every open tab ([fa8f32d](https://github.com/Vibiz-ai/principia/commit/fa8f32db3ddd83bfd83a2e5e38291a19d054c4d2))
* **ci:** stop the stall test and smoke install from failing main (PR-91) ([3b09be0](https://github.com/Vibiz-ai/principia/commit/3b09be0996a6c8aded4ba3d1e6b02a0ec7cab09a))
* combine the open PRs for the 0.4.4 release (PR-88) ([deaeb8f](https://github.com/Vibiz-ai/principia/commit/deaeb8f0d8f4ef66b0c6c7c004ea82ebe0885ee0))


### Reverts

* drop the one-click company card flow ([2346633](https://github.com/Vibiz-ai/principia/commit/2346633f011af10a3e0a2bba7fb9b548b64d7bdd))

## [0.4.3](https://github.com/Vibiz-ai/principia/compare/v0.4.2...v0.4.3) (2026-10-31)


### Features

* agents run with no limit unless you set one (PR-69) ([6a138e2](https://github.com/Vibiz-ai/principia/commit/6a138e2ca212e8c9e8d345a1979cba29e1b3271c))
* **agents:** remove the time limit on agent runs (PR-80) ([6dc2251](https://github.com/Vibiz-ai/principia/commit/6dc2251e45a1d0b7449e1b6084fb497d64047a0b))
* **agents:** remove the time limit on agent runs (PR-80) ([ac0c525](https://github.com/Vibiz-ai/principia/commit/ac0c525bc13fad4e4a3031dad25af14fe74b534e))
* **board:** restart tasks stopped by a usage limit when it resets (PR-70) ([8900dfd](https://github.com/Vibiz-ai/principia/commit/8900dfd7c2fd233273673fd80d6c817348223d10))
* **board:** say when a task or run waits for a free slot (PR-64) ([1b46614](https://github.com/Vibiz-ai/principia/commit/1b4661466a2a5585ed34860da98cc95e6cd3eee0))
* **chat:** replies that read easily: answer first, clear spacing, next step stands out (PR-60) ([35022b2](https://github.com/Vibiz-ai/principia/commit/35022b2910d376afa8564185f64340cb7d928bd9))
* **chat:** slash commands and /usage in every chat, on the phone too ([197b9b0](https://github.com/Vibiz-ai/principia/commit/197b9b05b0d95926e5b4cda6db1f0e797a023bad))
* **chat:** slash commands and /usage in every chat, on the phone too (PR-81) ([b437a7b](https://github.com/Vibiz-ai/principia/commit/b437a7bae207e8d2069c3466365bf14df378c54b))
* **chats:** right-click a chat in the sidebar to close it (PR-59) ([da7bbf5](https://github.com/Vibiz-ai/principia/commit/da7bbf54efb1f08626549e7d69fca24e069a435a))
* combine open PRs for the next release (PR-75) ([4295974](https://github.com/Vibiz-ai/principia/commit/42959744a4772bd013d6870862cdf665205bded1))
* **dashboards:** activation & churn in one place, read from PostHog (PR-61) ([e16047d](https://github.com/Vibiz-ai/principia/commit/e16047de67e423f2617532a7df62a1a9b32c9f01))
* **phone:** say when a task waits for a free slot on the iPhone app (PR-67) ([0b1ac6f](https://github.com/Vibiz-ai/principia/commit/0b1ac6f725ff0f81b32473b476ba694afd18a786))
* **phone:** the phone finds the Mac by itself after a reboot (PR-73) ([b517f9a](https://github.com/Vibiz-ai/principia/commit/b517f9a9a390880e3e9e42fda2139ea2a6d40a0a))


### Bug Fixes

* a quit or crash no longer loses a person's chat message (PR-65) ([dca23b9](https://github.com/Vibiz-ai/principia/commit/dca23b983e819a727b64b35e879d451bad3998a7))
* an asker stops waiting when a question delivered into a task gets no answer (PR-74) ([55a5ff7](https://github.com/Vibiz-ai/principia/commit/55a5ff7972fa03e4eb9ef91f974707c107fae7a0))
* an asker stops waiting when a question delivered into a task gets no answer (PR-74) ([41062d5](https://github.com/Vibiz-ai/principia/commit/41062d5e917067a8d26661425da0e5a5102f4eab))
* an asking agent stops waiting when the reply run ends with no answer (PR-72) ([1728461](https://github.com/Vibiz-ai/principia/commit/172846183f899e2e4b4ba9c6b48eb2cba940b278))
* **board:** a usage-limit restart keeps the consent of its start ([7545bf5](https://github.com/Vibiz-ai/principia/commit/7545bf5cf0e51db043559a4a0b9a3511d38954be))
* chat replies never wait behind long work or go quiet (PR-62) ([bab157e](https://github.com/Vibiz-ai/principia/commit/bab157e7aec271815c109be3a5a07936e89db9d3))
* **chats:** a closed chat comes back when a turn finishes or needs you ([20d52a7](https://github.com/Vibiz-ai/principia/commit/20d52a7bf39e26218d351aaf3b836d3f6a95c98e))
* close the remaining ways a chat message goes unanswered (PR-68) ([85d7725](https://github.com/Vibiz-ai/principia/commit/85d77256d51753c55ee322a10e0872de0730db2b))
* **dashboards:** read activation after signup, honor Leave out on saved views, keep page names intact ([5f5b92b](https://github.com/Vibiz-ai/principia/commit/5f5b92b01ddd0241c3ed023c63118d506c537095))
* **dashboards:** read PostHog's live answers through a sign-in (PR-63) ([ba42d37](https://github.com/Vibiz-ai/principia/commit/ba42d37f95863691650d288afa9f7dc081127fa2))
* **forum:** settle replies after their harvest, keep the retry per message, count spent wakes ([62fd2c6](https://github.com/Vibiz-ai/principia/commit/62fd2c6fa8ee1b7336d51c7311f44c23a1774c3a))
* **phone:** a caller over its limit no longer uses up the global address quota ([236d463](https://github.com/Vibiz-ai/principia/commit/236d4631e0b61f875ad29de56f5cdc99a7147dfb))
* **phone:** end a kept tunnel after any exit, and only the process that was kept ([a41f59b](https://github.com/Vibiz-ai/principia/commit/a41f59b74608c939314c5e7f2c4efb9614107818))
* **phone:** keep the Mac's address across restarts so phones stay connected (PR-71) ([aaadb9e](https://github.com/Vibiz-ai/principia/commit/aaadb9e6ebcded48ca9997331a5836d0270a9df7))
* resolve the Codex review findings on the open PRs (PR-79) ([33999b7](https://github.com/Vibiz-ai/principia/commit/33999b7edede4772d5c40ca67e9eec1e8e653643))

## [0.4.2](https://github.com/Vibiz-ai/principia/compare/v0.4.1...v0.4.2) (2026-10-30)


### Features

* act on "go ahead", close review tasks whose PRs merged, a chat box that grows (PR-55) ([4a6a1c8](https://github.com/Vibiz-ai/principia/commit/4a6a1c87cd925d0edf7e025980ded8340cd5c03b))
* act on "go ahead", close review tasks whose PRs merged, a chat box that grows (PR-55) ([4be4035](https://github.com/Vibiz-ai/principia/commit/4be403566d5a7337dd53b1554f18977e10940802))
* **chat:** fold the task dock to one line, close a card with ×, show two at a time ([e2a04d1](https://github.com/Vibiz-ai/principia/commit/e2a04d168c01a1f924aa29e878e206924f129201))
* **chat:** fold the task dock, close Needs-you cards, show two at a time (PR-53) ([a502536](https://github.com/Vibiz-ai/principia/commit/a502536827a39d01c92942769ba21feac4ac0738))

## [0.4.1](https://github.com/Vibiz-ai/principia/compare/v0.4.0...v0.4.1) (2026-10-29)


### Features

* calmer sidebar, closable rail popover, honest Needs you ([e22a3ca](https://github.com/Vibiz-ai/principia/commit/e22a3ca72a83d504b20ff6e5ed2d1a3ea176622b))
* **forum:** drop an image anywhere on a channel or thread ([0ae3d49](https://github.com/Vibiz-ai/principia/commit/0ae3d49594c9edc3c3e81462ec312a5e3da2b75f))
* **forum:** image drop anywhere + new features bump the patch number until 1.0 ([b679e4e](https://github.com/Vibiz-ai/principia/commit/b679e4e09b7b68ebfce75c1ffd72add760e1ff29))


### Bug Fixes

* **home:** Answer opens the task's chat with the question in view ([d9ebf49](https://github.com/Vibiz-ai/principia/commit/d9ebf49e84a4d407aa9e0ce19f134a93628a8aba))

## [0.4.0](https://github.com/Vibiz-ai/principia/compare/v0.3.0...v0.4.0) (2026-10-29)


### Features

* **board:** agents work on several tasks at once; a busy checkout gets its own worktree ([acff207](https://github.com/Vibiz-ai/principia/commit/acff207410c07968079a48d7083939b31fcbbff9))
* **chat:** a task that stops for you asks in its conversation, as the agent who filed it ([fd36b27](https://github.com/Vibiz-ai/principia/commit/fd36b27d2489a95a1bd101315cf4203d42eb952e))
* **chat:** dock working tasks above the composer ([d99ebb1](https://github.com/Vibiz-ai/principia/commit/d99ebb166d8ac8a79978fb24656fdd946da38543))
* **chat:** dock working tasks above the composer ([8f14ea8](https://github.com/Vibiz-ai/principia/commit/8f14ea86807096c51b0e7da35dbb7b767abe5618))
* **chats:** real conversation titles and specialists created on demand ([3e49b15](https://github.com/Vibiz-ai/principia/commit/3e49b15043367926ddb9266aad87ad89cf1dba6a))
* **chat:** task cards show the run working, its live log in place, and why a queued task waits ([bf27f08](https://github.com/Vibiz-ai/principia/commit/bf27f08e7e01cf0709bdbba23f5786b948624a86))
* **chat:** tasks are the conversation's subagents, and a task is a chat ([1ad79e9](https://github.com/Vibiz-ai/principia/commit/1ad79e943286593df81a7d1ba4a436fdb5b3709b))
* **chat:** tasks are the conversation's subagents, and a task is a chat (stacks on [#72](https://github.com/Vibiz-ai/principia/issues/72)) ([233d7d3](https://github.com/Vibiz-ai/principia/commit/233d7d3221ec6deb8d163eb4117299e5248c10d5))
* **claude:** sign in to Claude Code from Principia, no Terminal ([893c1bc](https://github.com/Vibiz-ai/principia/commit/893c1bc2371a46836de0bba347ec7bc194373ab9))
* drop images into any text box; switching company reopens its last screen ([c150645](https://github.com/Vibiz-ai/principia/commit/c150645eb257535ec34b9ffe4ffcfaee6ab97684))
* **live:** clicking a live item opens the task's run streaming in Chats, labelled by what runs ([ef20249](https://github.com/Vibiz-ai/principia/commit/ef202491513f697ce933b970370b4ff29366c761))
* **phone:** add photos to a chat from the iPhone ([f855c28](https://github.com/Vibiz-ai/principia/commit/f855c282c4491280c056e1f6d96b55fd7219756e))
* **phone:** start a new chat from the phone ([aa7cb61](https://github.com/Vibiz-ai/principia/commit/aa7cb61482080f92d6b44a818b45cb9c381dba01))
* **sidebar:** Team unfolds into departments and their dashboards ([021063a](https://github.com/Vibiz-ai/principia/commit/021063a8cd2c52cba6ee9ac7ac9d566692bb385a))


### Bug Fixes

* ask to move Principia to Applications; Connect warns from the DMG ([bf8a891](https://github.com/Vibiz-ai/principia/commit/bf8a891e9d15b716529de6d8e3724b2de18492ec))
* **board:** a card dropped on Done is done ([9586cc6](https://github.com/Vibiz-ai/principia/commit/9586cc6288ed0b7337e40a851d50e81acfc09a3d))
* **browser:** closing the panel beside a browsing chat sticks ([8bd3cc2](https://github.com/Vibiz-ai/principia/commit/8bd3cc29715701bd1015f85b849edbef28c2f9f3))
* **browser:** each chat and task gets its own tabs; the panel opens only beside the chat that browses ([4f08687](https://github.com/Vibiz-ai/principia/commit/4f08687d1eb5525060199e1e231768830beb9e30))
* **browser:** let the browser panel be dragged much wider ([a221f38](https://github.com/Vibiz-ai/principia/commit/a221f386a0353dfb5e73a01d2916c2ec2214a779))
* **chat:** escape the task identifier fully in notStarted's patterns (CodeQL) ([b1b2c78](https://github.com/Vibiz-ai/principia/commit/b1b2c78ffa0c6879606068362ba560629ebe5876))
* **chats:** drop images into New conversation; Home's answered row opens the chat ([c98103d](https://github.com/Vibiz-ai/principia/commit/c98103d7a2ac496fe2b6fa8b95ee5e9d449714b3))
* **chats:** Send waits for images still being saved (Codex on [#79](https://github.com/Vibiz-ai/principia/issues/79)) ([a04da16](https://github.com/Vibiz-ai/principia/commit/a04da16009c104ae66a281d6728c0418282295bf))
* **chat:** the founder's answer or "go ahead" starts the task; only answers are routed to its question ([a727fe2](https://github.com/Vibiz-ai/principia/commit/a727fe210e7bd12ab084a712960f2c2d05f369b7))
* **chat:** the founder's answer or "go ahead" starts the task; only answers are routed to its question ([d3f3538](https://github.com/Vibiz-ai/principia/commit/d3f353833baeb93db1f20cf6f7850caeddcbbe13))
* **claude:** don't read a signed-in Mac as "nobody signed in" ([1172117](https://github.com/Vibiz-ai/principia/commit/11721173dfa0d432ef6bd250253832e50a705ad6))
* never ask to move in a separate instance or the smoke test ([cfbbc81](https://github.com/Vibiz-ai/principia/commit/cfbbc817edfdd35d5d9e9adc73ad017f3f899a8b))
* **onboarding:** GitHub picker lists organisation repos too ([158db5c](https://github.com/Vibiz-ai/principia/commit/158db5cd1bc0cf19b46a90edf9f8b7850560c7d8))
* **phone:** an agent's first chat message keeps the desk history above it ([4379d4c](https://github.com/Vibiz-ai/principia/commit/4379d4ca35a596ffed1763c7f832a91c25fed1b8))
* **quit:** a failed or early quit can no longer leave the app unquittable ([4b3dc3c](https://github.com/Vibiz-ai/principia/commit/4b3dc3c9273fddcdb0266233666082f73fc5513b))
* **quit:** a failed or early quit can no longer leave the app unquittable ([62c0321](https://github.com/Vibiz-ai/principia/commit/62c03211532ab4b99ce57d93370fc966a29adc5b))
* **quit:** clear the startup watchdog once boot settles, so Cancel on the deferred quit stands ([3855e2e](https://github.com/Vibiz-ai/principia/commit/3855e2e7d0853d0265f77b220ae0709c1eaa34be))
* **reaper:** never list Principia's own launcher or helpers as leftovers ([7745975](https://github.com/Vibiz-ai/principia/commit/77459759996415cfd28b7487f155ed883aa83a1c))

## [0.3.0](https://github.com/Vibiz-ai/principia/compare/v0.2.0...v0.3.0) (2026-10-27)


### Features

* **chat:** live task card in conversations; results come back to the chat ([17ec6ed](https://github.com/Vibiz-ai/principia/commit/17ec6ed0cc4e94fe656c2e436819ff69ee3c5db1))
* **chat:** live task card in conversations; results come back to the chat ([4199d12](https://github.com/Vibiz-ai/principia/commit/4199d12b0e86b28978b7db8a64461119f33fa876))
* **chat:** task cards for tasks a chat files with company_file_task / task_create ([dd818db](https://github.com/Vibiz-ai/principia/commit/dd818db143cb8ffd2741783d9419323bdddfadd5))


### Bug Fixes

* **mac:** temple app icon and a drag-to-Applications dmg window ([43df75b](https://github.com/Vibiz-ai/principia/commit/43df75b3962ac7d31d07598120e0ce091bbd8a2f))
* **mac:** temple app icon and a drag-to-Applications dmg window ([1a3e12c](https://github.com/Vibiz-ai/principia/commit/1a3e12c2b050bb12edf960fc31b5a29674590a1a))

## [0.2.0](https://github.com/Vibiz-ai/principia/compare/v0.1.0...v0.2.0) (2026-10-27)


### Features

* **chats:** New conversation + Recent; Principia routes, one destination ([9555c59](https://github.com/Vibiz-ai/principia/commit/9555c595c27516390caad5d5f73907189cd4a9da))
* **chats:** New conversation + Recent; Principia routes, one destination ([1bb479c](https://github.com/Vibiz-ai/principia/commit/1bb479c3e2418b1f3b29e6966a916103216e516e))
* **connections:** one connection per service, shown everywhere it is used ([cc1f98c](https://github.com/Vibiz-ai/principia/commit/cc1f98c94d897e5e51c119e31eb545d45cf5964a))
* **help:** principia_help, a built-in "how to use Principia" for agents ([c09358a](https://github.com/Vibiz-ai/principia/commit/c09358ab29d2c3b2e9d4e5dd4457f069d5b0d43d))
* **help:** principia_help, a built-in "how to use Principia" for agents ([e8aefd3](https://github.com/Vibiz-ai/principia/commit/e8aefd30804b979395f1cfd87a521d09d86e6769))
* **ios:** ready for TestFlight: demo mode, privacy manifest, upload pipeline, privacy page ([963677b](https://github.com/Vibiz-ai/principia/commit/963677b0a8acb32a1389c649562b2a9991622127))
* **landing:** drop the app screenshots while the UI moves fast; the share card is the forum engraving ([27d1419](https://github.com/Vibiz-ai/principia/commit/27d14192a2abc5293b926163244262d42e14efe5))
* **landing:** lead with the product, the small stuff moves to a changelog ([ef0d190](https://github.com/Vibiz-ai/principia/commit/ef0d19084b222095c945d77127839f6c794b1ea7))
* **landing:** lead with the product; small updates move to a changelog ([7032e08](https://github.com/Vibiz-ai/principia/commit/7032e08a23f02dd8759f118a039a88ea4c4fa2b5))
* **landing:** the changelog is its own page (/changelog/), linked from the footer ([38e7f4b](https://github.com/Vibiz-ai/principia/commit/38e7f4b8b3decfc52542f8978215256d8034d16b))
* launch useprincipia.com with the unsigned Mac preview download ([8d261b9](https://github.com/Vibiz-ai/principia/commit/8d261b94cd57a2e1f9c7d027f745e7ec2d7d9fc2))
* **sounds:** short, synthesized sounds for the moments that matter ([f28c4c6](https://github.com/Vibiz-ai/principia/commit/f28c4c60b0bb1c53fa8ecbd5604529fbc1c3694d))
* **usage:** Token activity on Spend, every token on this Mac ([99bc357](https://github.com/Vibiz-ai/principia/commit/99bc35744e558ec59a94127357fbba14ddf366ab))


### Bug Fixes

* **connections:** "Connect a service once" (was "Connect one once") ([13bdb03](https://github.com/Vibiz-ai/principia/commit/13bdb034c1076f7fc6ca10dad49c9c34454f3b69))
* **onboarding:** the New business ✕ closes again ([dcb4714](https://github.com/Vibiz-ai/principia/commit/dcb4714a682ff49dcb9864c356f30e1f59c46dfc))
* **onboarding:** the New business ✕ closes again (the body sat over it at the same z-index) ([670b2d6](https://github.com/Vibiz-ai/principia/commit/670b2d689dd14c55f8cfbd2b40d0a565fe574c66))
* **onboarding:** the New business ✕ closes again (the body sat over it at the same z-index) ([3cc4aea](https://github.com/Vibiz-ai/principia/commit/3cc4aea01258d709a3c4eee3ab19ac1e5432de21))
* **phone:** chats open at the newest message and stay live on the iPhone and web apps ([436121a](https://github.com/Vibiz-ai/principia/commit/436121a66e5a27fb042fb2336df6c83a11822261))
* the Scorecard badge and every gh -R / --repo line name Vibiz-ai/principia; scrub a private folder name from three comments ([e6af65e](https://github.com/Vibiz-ai/principia/commit/e6af65eb91093f262ba0063603486f4179d92e16))
* **website:** draw the GitHub mark inline (lucide-react 1.x dropped brand icons) ([350f4bb](https://github.com/Vibiz-ai/principia/commit/350f4bb031db12cd361eaaac5cd1f92eaa522537))
