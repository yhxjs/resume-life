# MCP 能力契约

由 `node scripts/check-mcp-contract.mjs --write` 从实际 stdio tools/list 和工作流目录生成。CI 使用无参数命令检查漂移。

版本 1.7.0；171 个工具（104 只读、64 写入、3 模型）；30 个工作流。

| 工具 | 权限 | 输入契约 SHA-256 | 输出契约 SHA-256 |
|---|---|---|---|
| `add_project_material` | write | `58c170114ca6c8a0c6d975fb858a701b747b85e55835e76b4270acf34ab5fe4e` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `analyze_application_jd` | llm | `0c0bc3ebd0e76ab4c3a261d733c96997929ef03e85cce0d9ebed8e1131017785` | `6fe6f1b263b8687fcce08546ae8b92270a3a7e012e2c2b39cdbc279be5df9293` |
| `answer_mock_interview` | write | `5de04ed9eb98eb458d6f9247e31fd3b3dbc9b327df1fbe357540252f4f39fee3` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `answer_series_interview` | write | `d902932b113d498193f2a90105a4257985ca065eaa63bbec70e02aa25a36b45b` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `append_mcp_upload` | write | `1142f01fdb071818667d3e7c1c4e619ce61d0e790829ae0643abb18d86affe9f` | `54fd1afab91adca3317acdb50cef05348517b67e9462144b42c680085c788d90` |
| `begin_mcp_upload` | write | `93df411ca01732f7fba26ecc4265bc01590fdce7af51e166a4f8a3958d63af5c` | `54fd1afab91adca3317acdb50cef05348517b67e9462144b42c680085c788d90` |
| `bookmark_practice_question` | write | `d22694fabf534faf2cf9651281b69e9b0677180aa155377b604ac6128adcceca` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `branch_resume_version` | write | `4ca4bf201edb03196ee4e0cb765474cdc397daf79d805801f51761c362fcb4ae` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `cancel_mcp_job` | write | `2c0596318d5f09fa1c477dce11e99d7280a2cbdb269f6a4571f86143304a5839` | `e3ac871b11374600cd34d854beeacae623c1cfe715513b111c081b7304b8fbe0` |
| `capture_project_repository` | write | `3595e39f5743d7ee9b03e8f68df9258ea97188a79813dd98792490a5bc63200e` | `cd8a4773146e0f550c52c087ebc67a92d7d325accf66322ecb89e844bcb9d48b` |
| `cleanup_mcp_cache` | write | `da6b1ca54dbfff58e0b1c2f0ae3f14aa48fa5ea38929073da4bb947b39fae3f2` | `095c1bf008c40d2b225ca49e3da13ca91f0cf0fb74c6e974fe61463d0c78729a` |
| `compare_resume_versions` | read | `3a5e22b1644f47fbfde6ebb5066e5df477ec00d5e2dc9df636f881698b346ec6` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `complete_mcp_upload` | write | `b943b363ff1a0b38c4c50b64177e45eb508a0e6365fd7431f5c7b0a780442ce9` | `54fd1afab91adca3317acdb50cef05348517b67e9462144b42c680085c788d90` |
| `create_application` | write | `d01a9344e1832a7b660befec40baab9cfa81db7e231010ed11213b69e4387bb9` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `create_notebook_category` | write | `aeaef1be04b8a9d6780d8baf47d2a1066e6ef62b91bf7913e1681ac2d9bd313e` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `create_practice_session` | write | `0ee499c35305f500b88580734d36e4f626bca8de7d5cc34d6c79abf860828dfc` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `create_preparation_task` | write | `494d59b32f6e463895f270164080b09d6d6a372457f3b87ea3cc76cbe2924e07` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `create_project` | write | `3ca3d485dd40ad62c4f4285be6fbeda28cdc9499592d505099e0c689e9badca8` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `create_resume_draft` | write | `438e43d2a35389820a356eae065848a80483ff532765d473cb14ffadd101cbc1` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `create_resume_template` | write | `e8c9705726d3dda05b3ad822134cf3f03b32ac9d953cf7caa64d7045376c3290` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `diagnose_application_resume` | llm | `0c0bc3ebd0e76ab4c3a261d733c96997929ef03e85cce0d9ebed8e1131017785` | `6fe6f1b263b8687fcce08546ae8b92270a3a7e012e2c2b39cdbc279be5df9293` |
| `draft_interview_review` | llm | `23540564e455a3e6ca8fe91ccd788706461fd6890e86565e8057ce443e6250c3` | `6fe6f1b263b8687fcce08546ae8b92270a3a7e012e2c2b39cdbc279be5df9293` |
| `export_portfolio` | write | `4e30bbe69d9e1ff05f13a86015aed38dd040fe10de128fc0e356057aa194733b` | `4ba63c3d1262d543efa69a13027ca9622837b494251cc9a8f9fd658e317bd94b` |
| `export_resume` | write | `6c1a6c1e5ca9920f483ea63b124e12c1c367286bf562c768727a457cb544ec57` | `4ba63c3d1262d543efa69a13027ca9622837b494251cc9a8f9fd658e317bd94b` |
| `extract_uploaded_file` | write | `b69c7da4f653cd05d1265ab3704f88b03352e78e23b7ceddd84eca6e6440d317` | `c93dd76730173b3bf009d4366a328148533f2a3b6e506811c0df70f107e6690c` |
| `finish_mock_interview` | write | `18b5c4404334007f217c1f80a3ea3553728a97f48a93c9aff9fd9b9d39d050a5` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `finish_series_interview` | write | `36ec34952f848c818bdc41d1e11d4d9009ef53bb9b0aa69d47f3e4aa91c94a5b` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `generate_preparation_plan` | write | `1474cb2d44904a52422c4fa1681ac429dc3cd089a671c42e94249863ec6454ef` | `b4287ea22141f8d1bf214747772649d8c4cb941e372c492dd6500ac80b5882a3` |
| `get_ai_draft` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `fc89e798e338ff65be9844dc531defea44363750337df4427cdcbcd44879e053` |
| `get_ai_generation_request` | read | `acaf0fe7c133e415de14c7c3282f4f5191ab551d4d2bfa7a0af4085ae934bcc7` | `970c7b88f78956168b39b7920ae155ac5430f026b2e25d9f9414fc179580e046` |
| `get_ai_workflow_context` | read | `62be71ec06f0ca8ddd036f457b98a52c33add01dea757c2588c1f310c50a23b4` | `f8d688e47e5826b255ee3266d5da194c05bcda3c0ea56b204d73ae521eb27597` |
| `get_application` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `aca1e7c29ffc519d7756085b180d63a41a52b04e1571a44c97fe4fb35f9b6c80` |
| `get_application_interview_questions` | read | `52c48cdf316b2cd90c74d708be6243a68d839f346011cebb81af015c5f5f254f` | `f2bfc58b43ec1926c4c85e916e93d33d077edbdc56d92d63b6bef57f80004d98` |
| `get_application_stats` | read | `8fd2f3a9f585458d28f458b18645b0336925be162090e94d153d80c9a0385370` | `2f615663b4765abd4d01cd0799f6a7ceb63f949bb4bb28df4ad16d65a413ecc2` |
| `get_bank_import_result` | read | `5788be9ed4262632f55733d9d40f0613363fecc08fe0f91668581f8e7ca4d9cc` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_career_record` | read | `08fdfc0b11b837f50eef151de0847e12d1174f06e8d79776c93e9df9f13f6e02` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_career_workflow_context` | read | `bd2042c6fcbcfb9209e3eedd2fa912d6be0b8badb5512ac43b1f992ae4cc8fdd` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_diagnosis_adoption_context` | read | `0c97048eb45169cfd0baf484a45b7aa240d9cf7191baaa70ae6293b90f644d1e` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_file_extraction` | read | `5788be9ed4262632f55733d9d40f0613363fecc08fe0f91668581f8e7ca4d9cc` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_file_import_context` | read | `ba9cf8738ba4e8907fee29b48fec6f9117a2592726ad8aa53faf0b1969d28b87` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_interview` | read | `e76889e1470a1df2f12ed59416e7a80f14d5caf5de76430b6ecc056d82402176` | `e9569e12063201c30bd9358dd31f2f1dbaada35c177f9a4d44df012c83381192` |
| `get_interview_review` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `f0d97599e7a74ba55ec7e565359301269f949409c4648ce5d0eb6bb8c31c9b55` |
| `get_interview_series` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `f537efdf2a665f449ff07ade912346a569b593d44b175aec9258003048a0555f` |
| `get_interview_series_context` | read | `5d8fdf2924084ce1dbcca7678e4536de8a239ca1b231e95773fd193a908471cb` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_interview_training_context` | read | `f1fcc45801f7a3ac6273e1d8d871547b93f23181ac87ce04f969f008700b800a` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_intro` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `368b14c36ecda1bd837d83c2ebd0d30848fae85b8e9f6c3b7e4b6a04d934e439` |
| `get_intro_generation_context` | read | `100b3ad40f28cbe41674f330ab3e2104c6d7992220cddd8cff260fa2ae6db9c1` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_jargon_generation_context` | read | `cb591d40d0de978768b4fbf8823d54339a490c485a6019d796826747b50c2d9a` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_jd_portrait` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `4c29c9070c6f4c09efdbf5a185b056c3736337f34a6345fd461bc0d954e1074b` |
| `get_mcp_job` | read | `2c0596318d5f09fa1c477dce11e99d7280a2cbdb269f6a4571f86143304a5839` | `e3ac871b11374600cd34d854beeacae623c1cfe715513b111c081b7304b8fbe0` |
| `get_mcp_job_result` | read | `7874ddf62bee890861cd12ba56f3ce62f09b1cd4a45cf15f54eb0c02e2ad6a44` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_mcp_status` | read | `61a831260edacb9f9856d6f0fd79ef17f02bcc465998d5b8c9a4f525e06db7c3` | `828f9048f7d1089dab6ed4e1f588266e49744a6bd772c5c169144e78eb7948e8` |
| `get_mcp_upload` | read | `b943b363ff1a0b38c4c50b64177e45eb508a0e6365fd7431f5c7b0a780442ce9` | `54fd1afab91adca3317acdb50cef05348517b67e9462144b42c680085c788d90` |
| `get_mock_interview_state` | read | `58925fa6e56670c42259b96f0544af5c253c38de8752d6da068abb3625a6b553` | `3cc666912dcb203941868922ff0f22ef651659fe54f81b2683f737a71573481d` |
| `get_notebook_entry` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `fd1d9fa96ba7e84c69dd999d9450274f4ddc9d1a12cb851c2dc30f61083e6a53` |
| `get_notebook_organization_context` | read | `e27455e5e0f0f9f2e461516bed3824ef62223f73911b8485d8dadbbb1e1286c1` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_portfolio_context` | read | `93db4a28a0a5c8a4ee3b72a50c4b1c7745ce776895da89de20216fae750f0a3b` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_portfolio_sources` | read | `8109f4efeb23e1f110d3f0d2c00eff2082997f2947f7a5f104e4b9c812efdee8` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_practice_answer_context` | read | `e7a677deac04837a3faeddad57763fab6e2c11eed43e844c212ef189d80247b5` | `4e0e0f3404faff7e9950d938fe8e8ba38afaf26a8136cbd7fab5922e69b2e246` |
| `get_practice_generation_context` | read | `20a3aa5849bb94a7724a2a844dd4bd5758609d575ca6e4fbb879c6310703625f` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_practice_question` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `d2b5cfe2a42810207995e0e51d36e99eae21b491b96b3dc5070e7a35066a0447` |
| `get_preparation_plan` | read | `79ac061d72045f0b2a8b38ed4085bdd0d49901ec7138fd627df6730877861bd3` | `b4287ea22141f8d1bf214747772649d8c4cb941e372c492dd6500ac80b5882a3` |
| `get_project` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `515c07c784fe0095124cc50397d180cfeb8546aba27cc2fcfc48c0b3a2738b79` |
| `get_project_material_context` | read | `1f46f6b07f00bbe5a7d7ad1a3c54f23bb91a31e5cdb8b5dee73b5545bbf1d6e4` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_project_summary_context` | read | `4b36735a3d0d533c2a4a5e015f987a85f98f9f5fd2ca9ffafd39fcaf6e098ee1` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_repository_capture` | read | `5788be9ed4262632f55733d9d40f0613363fecc08fe0f91668581f8e7ca4d9cc` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_repository_catalog` | read | `8109f4efeb23e1f110d3f0d2c00eff2082997f2947f7a5f104e4b9c812efdee8` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_repository_evidence_diff` | read | `b7117149b45f533c21a68ef495620f365e0c5b63687ad565ccc54a55dc6d4845` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_repository_evidence_version` | read | `caeeaefbe3e79031630e0c0f35c72360f8937d5413822cf7b5e7f092358e4d2c` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_resume` | read | `352c72bba3547f02cee8ecfd8d23f3fe9ad2a0f0b4bb22215cf66dee43bc14bc` | `13cd5fd07d299849cbf1abbdb625928f4f7456a703d3937348759b57c5e235ab` |
| `get_resume_avatar_context` | read | `8a7e4ee7102c73f80c834b54f7c032ed41d060bbdc653617976c96f8cb4dcb8d` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_resume_diagnosis` | read | `d54ec4ea57bbd42b77cbd6ddf24916f08bf3b293fbde7a20183e93b19523e86e` | `8923e75aaeaeec0b07872034a2e5a151fdde0d90b9b905b09628357c6eb840ae` |
| `get_resume_draft_context` | read | `f7f2523a4135db28e6158f70c25ac80f8eb23b1a478b4cd48eedfae8c2c21e56` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_resume_export_context` | read | `e08bbfd6ae34b11aba3ffb18d0b1df5a052f76dde6de36c268c489d4081e6072` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_resume_layout_context` | read | `8a7e4ee7102c73f80c834b54f7c032ed41d060bbdc653617976c96f8cb4dcb8d` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_resume_template_context` | read | `34e5f41fea50ffdb146f616bbf70cf745cbcd54179b4e6600298f9ae53604d79` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_resume_version_context` | read | `a805e461dc277276c63a825621780473f20c28a352e4f332493198aab774aba3` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `get_review_card` | read | `499f03f0a865127840863c0ae0aec98f74339ff3a2b17d7229dd27b96ba0b6f0` | `7df1d31186aec14ff258bec914911ab288d7e9cbe96d3135a3d7d9afbf10ad8e` |
| `get_review_submission` | read | `7d6be71776ec715d3de60b3d33602bf5fac6d4b0cff6aad97f0ab0f3a7d52034` | `d71d99e62dd21c915eb6cc3ccdebbea2fdce469f5dddbeed6bfc9f7f0ada0968` |
| `get_series_interview_state` | read | `56783b114bef5579e73cd1da3b2c10edfa53e2f38cd1e656ab88cfaa478b2808` | `3cc666912dcb203941868922ff0f22ef651659fe54f81b2683f737a71573481d` |
| `get_today_priorities` | read | `d87cc70bc47b74697e8be2c9da7b6d235336fd9f37555d339357b05db9bc9cad` | `bf919275d90e56ffb94e02ab7cb1b52e661a589d78a0623241420f39cb97e015` |
| `get_workflow_catalog` | read | `902c00a957e3fec4cd03420351814fbffa5084139dcf6bc4962b9ad7c8e25f6b` | `1a89b77837e29c36d9e1211747d7135c39069af79d9d32109d3092ce11293a6f` |
| `list_ai_drafts` | read | `c81439d851cb43df62758470b9b3e933bf1ba702c73810507ad80407e1f676aa` | `4d50cc963233ee57b6a80749bb093669f75355c6dc0b43c17237cb00387beaf3` |
| `list_application_history` | read | `3bba05f9dcb66a3e9b1621b0490f2b40c35967ca5df829f9fceaf147f27773f2` | `13018b962438120b938b1041fdbc998fb65c320df35d72d368305771045fe294` |
| `list_application_interviews` | read | `3bba05f9dcb66a3e9b1621b0490f2b40c35967ca5df829f9fceaf147f27773f2` | `3515f85daed579e5a9d92f5782feb41dd204978eef0594d469fca5fd96b39162` |
| `list_application_preparation_resources` | read | `55d3961a61fb2c9e7f72853a61b29a10a4d3760be118cf782f4c747a03933cb5` | `bc583502d66d2856eeb37e868121e7d7513e6025b71abdd3dd1780fa7caa9a7c` |
| `list_applications` | read | `57435b5363c0498878691b47c2cf09e03e4c6ccbdd3600b498ea339221cfcfb5` | `6777dbf13f2db44f42fcc7d1c3ad8f29093bf6e667d070411deba2bf617c499e` |
| `list_bank_directions` | read | `986ce9a330b95ad4320e169942a159ab0d2810ef4a18b2dc89683ba485232a2d` | `6014b9c19655efabde70025fd45e70bde102a1683469a6af94631d173dfd2b59` |
| `list_bank_entries` | read | `d65797b8662b0b9dd4201a1b9eb647451833bd9fb1ef04446e29df52d9363242` | `149b2a896f532b4ea719ebbc328f5e9b1a039cab391daaffc43145910c654d37` |
| `list_career_records` | read | `0c634b214a6ef61eb24eac4b4bb84bb6579fb34eedee17146ad1043b65244073` | `fdad336037889aeb2d68ae3f00acc77643498f45e1f3914e69bf483734a7c62d` |
| `list_interview_reviews` | read | `042d41ff76ac5a2b2c4ec0c8f0e27e223cc2c36d38677ae77a31c4103b1a575b` | `dbdb6445d9490d40761457ec18935d2591af20297b82e2adf0fa7526135456e2` |
| `list_interview_series` | read | `049d005f9001881440c3b2e515955e3bd142e97beaa7d69a6898f6041b8847ef` | `b2436bcccbe23a4eaba5d301909a904497b52840a42b4d70c31365d06a19b03f` |
| `list_interviews` | read | `042d41ff76ac5a2b2c4ec0c8f0e27e223cc2c36d38677ae77a31c4103b1a575b` | `91402414902a07a2092df23a94fec978888b3f8f1dffdcc046df6009df92d601` |
| `list_intros` | read | `049d005f9001881440c3b2e515955e3bd142e97beaa7d69a6898f6041b8847ef` | `81d319dec5a041493022bcc9f20ab23ce7fe861ba1f30adb235be8c42a1a6294` |
| `list_jd_portraits` | read | `986ce9a330b95ad4320e169942a159ab0d2810ef4a18b2dc89683ba485232a2d` | `791840deeab7ee71400b4291e061a2532a4446801c9eafff762901ad5d1c0034` |
| `list_mcp_jobs` | read | `675587a6402a36e25a4eb60be4bc7b7c4c0ce577fe82de47a019a277f521325a` | `eef321390e4d288da558beca7bf6808b3da6774037ac4462a30e9d2ae0683eb2` |
| `list_mcp_operations` | read | `151219028a892d1b38240ed435fab4f317a21b63614352c235cd3355a32b1533` | `7ad2ee5d8aace376eda25fc4e991fe9920dd1af44bbeca0933c3db572bd875f4` |
| `list_notebook` | read | `cdeb1c0d8ae7d77ccadf5dc3e9148912b9d2a08e35d50e27929d7e46c2431819` | `1700092218c106c87a51a5caa75df6b851cc9e6ac8f6c5b99c3ad47087fe201e` |
| `list_notebook_categories` | read | `675587a6402a36e25a4eb60be4bc7b7c4c0ce577fe82de47a019a277f521325a` | `5d361ecf9cbc1fd84e9ce3876d8d3c287035cb972cc5e628416e27d58970e89b` |
| `list_practice_questions` | read | `2966f276024203caa67f68250725c88ffe7149ad5050a5e22291aeb66df4fe94` | `a9b81c1fa0a327db67be7c50f23133df92eb1fa538fd0bf4ea2b914decd796e1` |
| `list_practice_sessions` | read | `f1e37a892f6f80569c88796ab67f2fd47a02ab9034593eab0851d5cdba685838` | `2614c4d616b052ec22cdd1e9b4aea534b2ccc2be2c8628f6ef9df13c0f6c1087` |
| `list_preparation_tasks` | read | `3bba05f9dcb66a3e9b1621b0490f2b40c35967ca5df829f9fceaf147f27773f2` | `be89a7bc1ec0e0949fd3efc1eb13ed0953b9da6e869fc49b9c55fe99ede22b6e` |
| `list_project_materials` | read | `3bba05f9dcb66a3e9b1621b0490f2b40c35967ca5df829f9fceaf147f27773f2` | `29f40832a889f35a9c86981155806d60b060f7defa38f3e240ec04146c8ac58c` |
| `list_project_summary_history` | read | `f161e6a852cf29ab12a9ed3b3ad5028d51d1e3779320174be3e86e632f6fae05` | `194174f0865c24d8de03ffdf1d02a435f8a2bff90f64486fe114f640a9d0f212` |
| `list_projects` | read | `042d41ff76ac5a2b2c4ec0c8f0e27e223cc2c36d38677ae77a31c4103b1a575b` | `26e22c8f4b9e52924450d707608be1cffe01e9497c1df26e07e396797a411e20` |
| `list_repository_evidence_history` | read | `f161e6a852cf29ab12a9ed3b3ad5028d51d1e3779320174be3e86e632f6fae05` | `f4ea3ba5fab8dd5bfccfc17d658560ae57333d923d940e0af4f59fa81a2b0f27` |
| `list_resume_diagnoses` | read | `6d5baf6ce18db594170585bc403266e6328821309ebf72d527d6a4358c5d6b47` | `aa42dfa8102aff1ec0fd490887e8e3cb390ed1ad446fee5563d5382d09e9b014` |
| `list_resume_versions` | read | `3bba05f9dcb66a3e9b1621b0490f2b40c35967ca5df829f9fceaf147f27773f2` | `2279855c2c8688364240b472b4cd46e042c4714904261c66042cc224b175208b` |
| `list_resumes` | read | `042d41ff76ac5a2b2c4ec0c8f0e27e223cc2c36d38677ae77a31c4103b1a575b` | `192472ba19efedb09aaf38832d4f6e32dc2458324d566ca6007cf18b02afe154` |
| `list_review_cards` | read | `01e32413274e80a349b79d58bf9b8bbfb94556c64570a168b092791f3ce95a47` | `d988dfc43a1fd4071f9e0da2ee091e429b27b85e455f678ceab2aed433e112f2` |
| `maintain_mcp_state` | write | `f52204dcae3055803afef9714bbc9730a869db36ffc2fb69b8c59438a20d05cd` | `0087608a9c0b3f59c23f4e56f37aec64c066051b8a5f38721d9631bf512b6fa8` |
| `move_notebook_entry` | write | `54272ba12316b5bdb24c378e90815f2b0dfb502e3b60aed222c79405d0f4887c` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `preview_application_edit` | read | `3cec1b5aa4dbe8cad410ce831ae896d2a16a86bbbb9777964a17b2e9c90b49c8` | `4dd8df4cd8829d4327eac2e0040d1f7d5f830dbaf79e13fd71b2d24db637310b` |
| `preview_application_rebase` | read | `bd16c89bf0bbabd55e14daa9ab4d94e2921e63427bf1c3bd984971cc229275b1` | `576dcaee82d08a6e27996c749e82d5332a21be19474ff68a04734fe2573dd816` |
| `preview_bank_import` | read | `f82f5b0a7bed0fbcb8fdf7f36d4dd549585b331769693256d42d3ce2ff63c390` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_diagnosis_adoption` | read | `cb39096c8e0b19f2db0994389ae22c6613b2a14668fe91c576eb9ea680ba2fc5` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_file_import` | read | `53c3ee0eecc7df0487407271c390bb89b2ccda6bf8b31d557692a06090cb8ab0` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_intro_edit` | read | `e8dbffbbb5cd008325245e5a5d381e36cc7b3c8a06de502fff1dbb94d856a65c` | `8713d5f265d93f2170211ae7580b8463ef0cb919026649e0018d253c13698fc0` |
| `preview_intro_rebase` | read | `fba2b87b3b339aaa0c461ff4f7b96f4e617ed2ebd6bb5d993348c72b1886a7c3` | `576dcaee82d08a6e27996c749e82d5332a21be19474ff68a04734fe2573dd816` |
| `preview_mcp_cache_cleanup` | read | `f52204dcae3055803afef9714bbc9730a869db36ffc2fb69b8c59438a20d05cd` | `8ed4f11f7cd9a10c462e152a9d925fb6f1de1d063160c050fd796be0a245fe98` |
| `preview_project_material_edit` | read | `e51d85ee26cdc78a9be17b7bfe86a7e657938e3aa6b149bd98fbfe1562922dc0` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_project_material_rebase` | read | `7a75e172a10f07905a0ff23c50648cb1f96eaed4f13f4c327ee78ec78e1b0897` | `576dcaee82d08a6e27996c749e82d5332a21be19474ff68a04734fe2573dd816` |
| `preview_project_summary` | read | `14ff04b90815a280f521fa24bd99a3ecd428dc4815c8ccb9d27aff3372259dc5` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_repository_evidence_update` | read | `9be59ccf81c5a657493156d7bef4971e08a7d49915e9071f1ae6817f00d79f7e` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_resume_draft_edit` | read | `7b76bc176ce6698f37a0a8e14815efcdf16974464e6d09b17fc29016f1000c02` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_resume_draft_rebase` | read | `a702e46de402012b14cecb9d71f8c52b3e25b615431cfe0768aa3d2c2e77bcba` | `576dcaee82d08a6e27996c749e82d5332a21be19474ff68a04734fe2573dd816` |
| `preview_resume_layout` | read | `5aa3ba2be397f8dbe701adcb1a93c8c8fa0ef86c48052eefc6b572930824998a` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_resume_template` | read | `1a37b1280372fcf054633ea8da08b78c6743f997e71aad6fb096f1fdf38938f7` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `preview_resume_version_branch` | read | `2dc34eca497e4bbbd67655d67ea618ee3d68caf073f4b4e91b62ec0abf791c25` | `51eba7c5de151d32cf20c0d8cdd6c28c03cf9f8eaf6da2fd5f5bebd35a0b66a4` |
| `publish_resume_version` | write | `a1f5a7fccfca9d3c1cb1c0af3b1e817e5efdd60a3f6eb185ee2f3a024e4dec83` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `read_export_artifact` | read | `e954595cfddde34d6d3246a02a156a84e430608422e6c8070d5bd57c87c03c46` | `966a033e85fbad97c4331b6079c6cdb7f68206df53f563d7fa21001f4730cd56` |
| `read_record_section` | read | `8bfbbce98a4e5c688e55495583929c6cc6272b4be294bb03f2f8cb081325060f` | `6f0e7dd6813d36e1b15b325c49a09b8aef128c390838a06d6c4d99cf809a4cc7` |
| `rename_notebook_category` | write | `9059ea5b88dd81e845101c36134b5659562381d52faa69cbab1b1f473876869e` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `reschedule_application_interview` | write | `f61760b8d067f6a94b6a5c2df3cb65c34b8eea308ab55ba0e892368c91731512` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_ai_draft` | write | `88256764353e62ee6baabdf1c4387862f6d490038ae2051351a159897221c9ca` | `16a2b1f53eeb0e42b3be735afd1d5932e5e702e949f806f6a94d72a25fb9b6a5` |
| `save_application_edit` | write | `9ee3656ae79c5db240ec97c1213e5a8a7d3e3b94a2e21f1be4d3590660b63d1b` | `96d7f5d39454241a54e84100bfa780add5daa2abb1669a75ffdfe3c16e60656a` |
| `save_application_interview_questions` | write | `5159f7719b8bc196c1b58bc31dc45f2c303fe2ca3d59b2cb0b59875b017d7747` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_bank_import` | write | `08e6973c4243849d0efc60f787fa43a3f3d447ece4488255939aba1a28dd180f` | `11f02e3fe723cfa32bb414aecddb263ce9378550c57d90167465e3488f877535` |
| `save_career_result` | write | `00f11b3e455b00f5764cb4cbe3a1e22cd827e68c734ffc95f77d6a68e72311b9` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_diagnosis_adoption` | write | `cb0fbb0027d66b2b86c7995cc35bbd1e69e20af4a15eb1b420933bb745dfc447` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_file_import` | write | `f4144b49825b3341790ddf3a1a4c51868eaf20fb0dea2aecc496d4820e51a01e` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_generated_intro` | write | `e48f2549e09a9c333f72a3b2b81dcb4d78772fad40ec2900b9d4f6e809842ad1` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_generated_practice` | write | `4af38c1cbadd23ea65cf7c437617f09e9904d8a5e097d70888381c36de5ce330` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_interview_series_result` | write | `22293d37993ddbb80a9d56318dba85d08208440f5192821cc863acbe279f24c4` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_interview_training_result` | write | `96476780fbacfae722037da2ed9a2838eea6412b7a2bba1903f42c92ba357c86` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_intro_comments` | write | `1d579da548713c97364374a7438bd840f95593d9ad4d024f140bb4a2fda1ad4b` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_intro_edit` | write | `00596f37f877e1c07f06ee0d77c23736f7a1cb7313567c910972de41772b8866` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_jargon_result` | write | `34dbc8f1e56a59ed462e2d858535ebcad19d7aa722af5cb14d3042cd2bd0df3d` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_notebook_note` | write | `43ddcb76bfdab9cebde49c21a5fb83fa8565f14b5988d26ba0f9880704911faa` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_project_material_edit` | write | `68834df310eb0c1d906ef0923d937457fe24b4b5300ee33833eb8c93d77322cc` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_project_summary` | write | `2be03347738f9985bf4063b05e21da9f72f9d8d8ed62f8e419258f626c0dd093` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_repository_evidence` | write | `fe339b839179aa6c67afab9b809a32154515864559e080f5bb392e3d0562079b` | `3c7f339a357b5330144d14366cbbc6775405daf7b0c9528023e06938d7cc4eae` |
| `save_repository_evidence_update` | write | `fce7172482bf4fa9bfd392d88a94a9e8b494465400c14ebe33ba425f581d31d4` | `ca5f52534bea923bead374257d25e2fbec91120e665b845c428283403aed704d` |
| `save_resume_draft_edit` | write | `4ad3221fdf614afaab31d68fee755850d12091811ef84c9fe742faab13967ed1` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_resume_layout` | write | `12577b832597091bc5dd8c81b802862616488961393fd0c95649b3b3c39a2755` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `save_resume_template` | write | `7126abfac3b60dee1fcc4fada1e7432286263efa69e7485eda84f369c589fb07` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `schedule_application_interview` | write | `a913b547eae88a2052d19aec27db8b8f460df491687ad6ad4bc108e3dc0d63e1` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `search_records` | read | `ef164517f0ddd245afd6ba5db76425decd9b11892eb3674715f15de48069ac12` | `2c2ce9a2ce697a24e74dcedca022f43b203b1aa95c9e9bdff3512b27f5691df2` |
| `search_records_page` | read | `dde34c5bc725be66d52da45c9e4ef180969c9172d6e84a3931175dd0c99e364e` | `897e5874b9671e2bba83396a3625864abb41c308c088a61242b60923c44d76dc` |
| `set_preparation_resource` | write | `202bd6fd9a04acc53198f737f6b40a337e8d85668b00fd2390f7e0c28ad0e1b8` | `e5c3b9d6398488add05e2a5b82935cb39975320a99357aa74b4e125c14784e9d` |
| `set_preparation_step` | write | `b8ce46cf476846ee89f397403e1903e69bbcbfc8422237d162289e4c0420ed1c` | `b4287ea22141f8d1bf214747772649d8c4cb941e372c492dd6500ac80b5882a3` |
| `set_resume_avatar` | write | `7f05a4c614f8a5d8d37f49f54c8e006be973c7d2c318aa62383cae61653f5988` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `start_mcp_job` | write | `358bcf6b0e282fdcfcae26bce9fe6164ebff473806ccd2387bff677657f18c96` | `e3ac871b11374600cd34d854beeacae623c1cfe715513b111c081b7304b8fbe0` |
| `start_mock_interview` | write | `80a159c63cb9350001e84c8b6b6e98b3f63261aa003feb6f9880feeec0b6bf58` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `submit_ai_draft` | write | `62e66db96e3181388f772ede78b5a937b25b04b5976d4b21566fb3297548977d` | `6fe6f1b263b8687fcce08546ae8b92270a3a7e012e2c2b39cdbc279be5df9293` |
| `submit_file_import` | write | `8e211d2add6bcb0f3d343c4810db530e9194e47e62efdd899d38c0b25613cac5` | `e44b8145b2b58c5586584ea96e3dadd25d9cce8ee1b287c97b6135c77beb6f8b` |
| `submit_practice_answer` | write | `748a213e1f28f33a176c109324ac891d248a90d492c824962bff69dc8388c4c7` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `submit_review` | write | `2e2128966cb1d5ad93af1acf5dca00e60bda287afbb25aef39faeb91d745dfc8` | `120d05ca552bcd930dbc239d2327c9776571894354d9e7a1fa81873cb9511f1d` |
| `update_application` | write | `0b0a8119319f76230aaadd6ab78e8a7ac53cddb81f4ae58fe64b7feccd4cfdc3` | `1071c48b5a42fe65b8f233fbbd0f69d85e51e4141a51ae7535653d01e6dd98a6` |
| `update_application_interview` | write | `2aced0df4c6b59ced9f2add596c8507f300f4fde59fe55b03f40c974ee371142` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |
| `update_preparation_task` | write | `7cd1408487a2b84cf20d2a9468b66f0fa635a77319cbab5e519a4fa9d40d74f5` | `79320c52f938e5ceb9c045ebcc7f039bb54fec35b5caebd21ccfe2d7a4f54fc7` |

| 工作流 | 必要能力 |
|---|---|
| `intro-generation` | `get_resume`、`get_intro_generation_context`、`save_generated_intro`、`get_intro`、`read_record_section` |
| `project-summary` | `get_project`、`list_project_materials`、`get_project_summary_context`、`preview_project_summary`、`save_project_summary`、`list_project_summary_history` |
| `practice-generation` | `get_practice_question`、`list_practice_sessions`、`get_practice_generation_context`、`save_generated_practice`、`list_practice_questions`、`get_practice_answer_context`、`read_record_section`、`submit_practice_answer` |
| `review-practice` | `list_review_cards`、`get_review_card`、`read_record_section`、`submit_review`、`get_review_submission` |
| `series-create` | `get_resume`、`get_interview_series_context`、`save_interview_series_result`、`get_interview_series`、`read_record_section` |
| `series-round` | `get_interview`、`get_resume`、`get_interview_series`、`get_series_interview_state`、`read_record_section`、`answer_series_interview`、`finish_series_interview` |
| `series-advance` | `get_interview`、`get_resume`、`get_interview_series`、`get_interview_series_context`、`save_interview_series_result` |
| `series-finalize` | `get_interview`、`get_resume`、`get_interview_series`、`get_interview_series_context`、`save_interview_series_result` |
| `salary-training` | `get_career_workflow_context`、`save_career_result`、`get_career_record` |
| `material-conflict-resolution` | `get_project`、`list_project_materials`、`get_project_material_context`、`preview_project_material_rebase`、`preview_project_material_edit`、`save_project_material_edit` |
| `intro-conflict-resolution` | `get_intro`、`read_record_section`、`preview_intro_rebase`、`preview_intro_edit`、`save_intro_edit` |
| `application-conflict-resolution` | `get_application`、`preview_application_rebase`、`preview_application_edit`、`save_application_edit` |
| `resume-conflict-resolution` | `get_resume`、`get_resume_draft_context`、`preview_resume_draft_rebase`、`preview_resume_draft_edit`、`save_resume_draft_edit` |
| `file-upload` | `begin_mcp_upload`、`get_mcp_upload`、`append_mcp_upload`、`complete_mcp_upload` |
| `file-import` | `get_mcp_upload`、`get_file_extraction`、`extract_uploaded_file`、`start_mcp_job`、`get_mcp_job`、`get_mcp_job_result`、`get_file_import_context`、`submit_file_import`、`preview_file_import`、`save_file_import` |
| `template-authoring` | `get_resume`、`get_resume_template_context`、`create_resume_template`、`preview_resume_template`、`save_resume_template` |
| `avatar-update` | `get_resume`、`get_mcp_upload`、`get_resume_avatar_context`、`set_resume_avatar` |
| `repository-incremental` | `get_project`、`list_project_materials`、`get_repository_capture`、`get_repository_catalog`、`get_project_material_context`、`capture_project_repository`、`get_repository_evidence_diff`、`preview_repository_evidence_update`、`save_repository_evidence_update`、`list_repository_evidence_history` |
| `filtered-search` | `list_applications`、`get_application`、`search_records_page` |
| `cache-maintenance` | `preview_mcp_cache_cleanup`、`cleanup_mcp_cache` |
| `project-file-import` | `get_mcp_upload`、`get_file_extraction`、`extract_uploaded_file`、`get_project`、`list_project_materials`、`get_project_material_context`、`start_mcp_job`、`get_mcp_job`、`get_mcp_job_result`、`get_file_import_context`、`submit_file_import`、`preview_file_import`、`save_file_import` |
| `resume-delivery` | `get_resume`、`get_resume_diagnosis`、`list_resume_versions`、`get_diagnosis_adoption_context`、`preview_diagnosis_adoption`、`save_diagnosis_adoption`、`get_resume_version_context`、`publish_resume_version`、`get_resume_export_context`、`export_resume`、`read_export_artifact`、`create_application` |
| `resume-layout` | `get_resume`、`get_resume_layout_context`、`preview_resume_layout`、`save_resume_layout` |
| `resume-version-branch` | `get_resume`、`list_resume_versions`、`compare_resume_versions`、`get_resume_version_context`、`preview_resume_version_branch`、`branch_resume_version` |
| `bank-import` | `list_bank_entries`、`preview_bank_import`、`save_bank_import`、`get_bank_import_result` |
| `notebook-organization` | `list_notebook_categories`、`get_notebook_entry`、`get_notebook_organization_context`、`create_notebook_category`、`rename_notebook_category`、`move_notebook_entry` |
| `project-material-edit` | `get_project`、`list_project_materials`、`get_project_material_context`、`preview_project_material_edit`、`save_project_material_edit` |
| `repository-evidence` | `get_project`、`list_project_materials`、`get_repository_catalog`、`get_project_material_context`、`capture_project_repository`、`get_repository_capture`、`save_repository_evidence`、`get_project_summary_context`、`preview_project_summary`、`save_project_summary` |
| `jargon-decoding` | `get_jargon_generation_context`、`save_jargon_result`、`get_career_record` |
| `portfolio-export` | `get_resume`、`get_project`、`get_portfolio_sources`、`get_portfolio_context`、`export_portfolio`、`read_export_artifact` |

工作流完整绑定契约 SHA-256：`ec0f2c801e314051846040967820c7e12094666f999940c01383ad1d47dd03f7`。

| 预设 | 工具数 |
|---|---|
| readonly | 104 |
| preparation | 112 |
| collaboration | 168 |
| training | 63 |
| authoring | 103 |
