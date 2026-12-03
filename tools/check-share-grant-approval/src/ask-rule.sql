WITH answer AS (
    SELECT $1::text AS person, c.covered, c.setting_id, c.reason
    FROM approval_covers($1::text, $2::text, $4::text, $5::text) c
), newest AS (
    SELECT d.id, d.decision, d.approved_how, d.setting_id, d.approved_by
    FROM {decision_table} d
    WHERE d.post_id = $3::text AND d.person = $1::text
    ORDER BY d.at DESC
    LIMIT 1
), standing AS (
    SELECT newest.id
    FROM newest, answer
    WHERE answer.covered
      AND newest.decision = 'approved'
      AND newest.approved_how = 'auto-setting'
      AND newest.setting_id = answer.setting_id
      AND newest.approved_by = answer.person
), decided AS (
    INSERT INTO {decision_table}
        (id, post_id, person, at, decision, approved_how, setting_id, mode, reason, approved_by)
    SELECT gen_random_uuid()::text, $3::text, answer.person, now(), 'approved', 'auto-setting',
           answer.setting_id, 'auto', answer.reason, answer.person
    FROM answer
    WHERE answer.covered
      AND NOT EXISTS (SELECT 1 FROM newest WHERE newest.decision <> 'approved')
      AND NOT EXISTS (SELECT 1 FROM standing)
    RETURNING id
)
SELECT answer.covered, answer.setting_id, answer.reason,
       CASE WHEN answer.covered AND NOT EXISTS (SELECT 1 FROM newest WHERE newest.decision <> 'approved')
            THEN coalesce((SELECT id FROM standing), (SELECT id FROM decided))
       END AS decision_id
FROM answer
