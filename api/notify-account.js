const { handle } = require('../lib/notify');

module.exports = (req, res) => handle(req, res, 'account');