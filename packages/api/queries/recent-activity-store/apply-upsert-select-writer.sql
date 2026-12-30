SELECT sequence, page_sequence FROM codexia_activity.writer
                 WHERE owner_key=$1 AND project_id=$2 AND device_type=$3 AND writer_key=$4
