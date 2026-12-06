const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const app = express();
const PORT = 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const db = new sqlite3.Database('./restaurant.db');

db.serialize(() => {
  // Menu items & inventory stock
  db.run(`
    CREATE TABLE IF NOT EXISTS menu_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price REAL NOT NULL,
      stock_quantity INTEGER NOT NULL
    )
  `);

  // Tables & reservation status
  db.run(`
    CREATE TABLE IF NOT EXISTS tables_info (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_number INTEGER UNIQUE NOT NULL,
      seats INTEGER NOT NULL,
      is_reserved INTEGER DEFAULT 0,
      reserved_by TEXT DEFAULT NULL,
      reservation_time TEXT DEFAULT NULL
    )
  `);

  // Orders & order items
  db.run(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_number INTEGER,
      customer_name TEXT NOT NULL,
      total_amount REAL NOT NULL,
      status TEXT DEFAULT 'placed',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      menu_item_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id),
      FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
    )
  `);

  // Seed initial menu items if empty
  db.get('SELECT COUNT(*) AS count FROM menu_items', (err, row) => {
    if (!err && row.count === 0) {
      const stmt = db.prepare(
        'INSERT INTO menu_items (name, category, price, stock_quantity) VALUES (?, ?, ?, ?)'
      );
      stmt.run('Beef Tehari', 'Main Course', 240, 25);
      stmt.run('Chicken Reshmi Kebab', 'Appetizer', 320, 15);
      stmt.run('Borhani', 'Beverage', 70, 40);
      stmt.run('Firni', 'Dessert', 110, 20);
      stmt.finalize();
    }
  });

  // Seed tables if empty
  db.get('SELECT COUNT(*) AS count FROM tables_info', (err, row) => {
    if (!err && row.count === 0) {
      const stmt = db.prepare(
        'INSERT INTO tables_info (table_number, seats) VALUES (?, ?)'
      );
      stmt.run(1, 2);
      stmt.run(2, 4);
      stmt.run(3, 4);
      stmt.run(4, 6);
      stmt.finalize();
    }
  });
});

// 1. GET /api/menu -> View menu & inventory
app.get('/api/menu', (req, res) => {
  db.all('SELECT * FROM menu_items ORDER BY id ASC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to load menu' });
    res.json(rows);
  });
});

// 2. PATCH /api/menu/:id/inventory -> Restock or update inventory
app.patch('/api/menu/:id/inventory', (req, res) => {
  const { stock_quantity } = req.body;
  if (stock_quantity === undefined || Number(stock_quantity) < 0) {
    return res.status(400).json({ error: 'Valid non-negative stock_quantity is required' });
  }

  db.run(
    'UPDATE menu_items SET stock_quantity = ? WHERE id = ?',
    [Number(stock_quantity), req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to update inventory' });
      if (this.changes === 0) return res.status(404).json({ error: 'Menu item not found' });
      res.json({ message: 'Inventory updated' });
    }
  );
});

// 3. GET /api/tables -> View tables & availability
app.get('/api/tables', (req, res) => {
  db.all('SELECT * FROM tables_info ORDER BY table_number ASC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to load tables' });
    res.json(rows);
  });
});

// 4. POST /api/reservations -> Reserve an available table
app.post('/api/reservations', (req, res) => {
  const { table_number, customer_name, reservation_time } = req.body;
  if (!table_number || !customer_name || !reservation_time) {
    return res.status(400).json({ error: 'Table number, customer name, and time are required' });
  }

  db.get('SELECT * FROM tables_info WHERE table_number = ?', [table_number], (err, table) => {
    if (err || !table) return res.status(404).json({ error: 'Table not found' });
    if (table.is_reserved) {
      return res.status(400).json({ error: `Table ${table_number} is already reserved` });
    }

    db.run(
      'UPDATE tables_info SET is_reserved = 1, reserved_by = ?, reservation_time = ? WHERE table_number = ?',
      [customer_name, reservation_time, table_number],
      function (updateErr) {
        if (updateErr) return res.status(500).json({ error: 'Could not reserve table' });
        res.status(201).json({ message: `Table ${table_number} reserved for ${customer_name}` });
      }
    );
  });
});

// 5. POST /api/reservations/:table_number/release -> Free up a reserved table
app.post('/api/reservations/:table_number/release', (req, res) => {
  db.run(
    'UPDATE tables_info SET is_reserved = 0, reserved_by = NULL, reservation_time = NULL WHERE table_number = ?',
    [req.params.table_number],
    function (err) {
      if (err) return res.status(500).json({ error: 'Failed to release table' });
      res.json({ message: `Table ${req.params.table_number} is now available` });
    }
  );
});

// 6. GET /api/orders -> List all orders
app.get('/api/orders', (req, res) => {
  db.all('SELECT * FROM orders ORDER BY id DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: 'Failed to load orders' });
    res.json(rows);
  });
});

// 7. POST /api/orders -> Place order & auto-update inventory
app.post('/api/orders', (req, res) => {
  const { customer_name, table_number, items } = req.body;
  // items format: [{ menu_item_id: 1, quantity: 2 }]
  if (!customer_name || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Customer name and at least one item are required' });
  }

  const itemIds = items.map((i) => Number(i.menu_item_id));
  const placeholders = itemIds.map(() => '?').join(',');

  db.all(`SELECT * FROM menu_items WHERE id IN (${placeholders})`, itemIds, (err, dbItems) => {
    if (err) return res.status(500).json({ error: 'Database error checking menu' });

    const menuMap = new Map(dbItems.map((m) => [m.id, m]));
    let totalAmount = 0;

    for (const reqItem of items) {
      const menuItem = menuMap.get(Number(reqItem.menu_item_id));
      const qty = Number(reqItem.quantity);
      if (!menuItem) {
        return res.status(400).json({ error: `Menu item ${reqItem.menu_item_id} not found` });
      }
      if (!qty || qty <= 0) {
        return res.status(400).json({ error: 'Quantity must be at least 1' });
      }
      if (menuItem.stock_quantity < qty) {
        return res.status(400).json({
          error: `Insufficient stock for ${menuItem.name}. Available: ${menuItem.stock_quantity}`,
        });
      }
      totalAmount += menuItem.price * qty;
    }

    db.run(
      'INSERT INTO orders (table_number, customer_name, total_amount) VALUES (?, ?, ?)',
      [table_number ? Number(table_number) : null, customer_name, totalAmount],
      function (orderErr) {
        if (orderErr) return res.status(500).json({ error: 'Failed to create order' });
        const orderId = this.lastID;

        const insertOrderItem = db.prepare(
          'INSERT INTO order_items (order_id, menu_item_id, quantity, unit_price) VALUES (?, ?, ?, ?)'
        );
        const deductStock = db.prepare(
          'UPDATE menu_items SET stock_quantity = stock_quantity - ? WHERE id = ?'
        );

        for (const reqItem of items) {
          const menuItem = menuMap.get(Number(reqItem.menu_item_id));
          const qty = Number(reqItem.quantity);
          insertOrderItem.run(orderId, menuItem.id, qty, menuItem.price);
          deductStock.run(qty, menuItem.id);
        }

        insertOrderItem.finalize();
        deductStock.finalize();

        res.status(201).json({
          orderId,
          customer_name,
          total_amount: totalAmount,
          message: 'Order placed and inventory updated!',
        });
      }
    );
  });
});

app.listen(PORT, () => {
  console.log(`Restaurant Management server running at http://localhost:${PORT}`);
});