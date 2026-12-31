SELECT COUNT(*) AS total
FROM units
WHERE (? IS NULL OR status = ?)
