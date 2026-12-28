SELECT c.name AS customer,
       COUNT(o.id) AS order_count,
       COALESCE(SUM(o.quantity * p.price), 0) AS total_krw
FROM customers AS c
LEFT JOIN orders AS o ON o.customer_id = c.id
LEFT JOIN products AS p ON p.id = o.product_id
GROUP BY c.id, c.name
ORDER BY total_krw DESC, c.id;
