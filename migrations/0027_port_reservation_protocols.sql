-- TCP and UDP are independent host port spaces, so a port number may be
-- reserved once per protocol (for example 3333/tcp and 3333/udp). The primary
-- game port uses the protocol of its server type (GeyserMC listens on UDP).
DROP TRIGGER server_ports_insert;
DROP TRIGGER server_ports_update;
DROP TABLE server_port_reservations;
CREATE TABLE server_port_reservations (
 host_port INTEGER NOT NULL CHECK(host_port BETWEEN 1 AND 65535),
 server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
 protocol TEXT NOT NULL DEFAULT 'tcp' CHECK(protocol IN ('tcp','udp')),
 PRIMARY KEY (host_port, protocol)
);
INSERT INTO server_port_reservations(host_port,server_id,protocol)
 SELECT host_port,id,CASE WHEN lower(server_type)='geysermc' THEN 'udp' ELSE 'tcp' END
 FROM servers WHERE host_port>0;
INSERT INTO server_port_reservations(host_port,server_id,protocol)
 SELECT CAST(json_extract(p.value,'$.host_port') AS INTEGER),s.id,
  CASE WHEN json_extract(p.value,'$.protocol')='udp' THEN 'udp' ELSE 'tcp' END
 FROM servers s,json_each(s.extra_ports) p WHERE json_extract(p.value,'$.host_port')>0;
CREATE TRIGGER server_ports_insert AFTER INSERT ON servers BEGIN
 INSERT INTO server_port_reservations(host_port,server_id,protocol)
 SELECT NEW.host_port,NEW.id,CASE WHEN lower(NEW.server_type)='geysermc' THEN 'udp' ELSE 'tcp' END
 WHERE NEW.host_port>0;
 INSERT INTO server_port_reservations(host_port,server_id,protocol)
 SELECT CAST(json_extract(value,'$.host_port') AS INTEGER),NEW.id,
  CASE WHEN json_extract(value,'$.protocol')='udp' THEN 'udp' ELSE 'tcp' END
 FROM json_each(NEW.extra_ports) WHERE json_extract(value,'$.host_port')>0;
END;
CREATE TRIGGER server_ports_update AFTER UPDATE OF host_port,extra_ports,server_type ON servers BEGIN
 DELETE FROM server_port_reservations WHERE server_id=NEW.id;
 INSERT INTO server_port_reservations(host_port,server_id,protocol)
 SELECT NEW.host_port,NEW.id,CASE WHEN lower(NEW.server_type)='geysermc' THEN 'udp' ELSE 'tcp' END
 WHERE NEW.host_port>0;
 INSERT INTO server_port_reservations(host_port,server_id,protocol)
 SELECT CAST(json_extract(value,'$.host_port') AS INTEGER),NEW.id,
  CASE WHEN json_extract(value,'$.protocol')='udp' THEN 'udp' ELSE 'tcp' END
 FROM json_each(NEW.extra_ports) WHERE json_extract(value,'$.host_port')>0;
END;
