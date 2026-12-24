import express from 'express';
import {gatewayAuth} from "../middleware/gatewayAuth.js";
import { gatewayPackingOptions, ingestBlanketProduction } from "../controllers/gatewayProductionController.js";

const router = express.Router();

router.get('/test', gatewayAuth, (req, res) => {
    res.json({ message: 'Gateway connection is healthy.' });
});

router.post("/blanket/production", gatewayAuth, ingestBlanketProduction);
router.get("/products/:sku/packing-options", gatewayAuth, gatewayPackingOptions);

export default router;
