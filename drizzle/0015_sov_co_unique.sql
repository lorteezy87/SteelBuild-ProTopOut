-- Remove duplicate change-order lines left by the earlier double-add race (keep the first; only lines never billed).
DELETE s2 FROM `sov_lines` s2 JOIN `sov_lines` s1 ON s1.`projectId` = s2.`projectId` AND s1.`coItemId` = s2.`coItemId` AND s1.`id` < s2.`id` WHERE s2.`coItemId` IS NOT NULL AND NOT EXISTS (SELECT 1 FROM `pay_app_lines` l WHERE l.`sovLineId` = s2.`id`);--> statement-breakpoint
ALTER TABLE `sov_lines` ADD CONSTRAINT `sov_project_co` UNIQUE(`projectId`,`coItemId`);
